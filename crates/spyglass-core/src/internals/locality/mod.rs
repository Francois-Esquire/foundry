mod context;
mod scopes;
mod types;

use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::config::policy::InternalLocalityPolicy;
use crate::internals::topology::{
    InternalDirectoryNode, InternalModuleNode, InternalModuleRole, InternalPackageTopology,
    PackageLocalImportKind, PackageLocalImportScope, PackageLocalReport, PackageLocalSymbol,
    internal_distribution, package_prefix, strip_package_prefix,
};

use context::LocalityContext;
use scopes::{build_lineages, build_scopes};

pub use types::*;

#[must_use]
pub fn analyze_symbol_locality(
    report: &PackageLocalReport,
    topology: &InternalPackageTopology,
    policy: &InternalLocalityPolicy,
    seed_kinds: &[String],
) -> SymbolLocalityReport {
    let prefix = package_prefix(&report.package.path);

    let module_by_id: FxHashMap<&str, &InternalModuleNode> = topology
        .modules
        .iter()
        .map(|m| (m.id.as_str(), m))
        .collect();
    let directory_by_id: FxHashMap<&str, &InternalDirectoryNode> = topology
        .directories
        .iter()
        .map(|d| (d.id.as_str(), d))
        .collect();
    let symbol_by_id: FxHashMap<&str, &PackageLocalSymbol> =
        report.symbols.iter().map(|s| (s.id.as_str(), s)).collect();
    let roles_of: FxHashMap<&str, &[InternalModuleRole]> = topology
        .roles
        .iter()
        .map(|r| (r.module.as_str(), r.roles.as_slice()))
        .collect();

    let lineages = build_lineages(&topology.directories, &directory_by_id);
    let scopes = build_scopes(topology, &module_by_id, &lineages);

    let mut neighbors: FxHashMap<&str, FxHashSet<&str>> = FxHashMap::default();
    for edge in topology.edges.iter().filter(|e| e.primary) {
        neighbors
            .entry(edge.source.as_str())
            .or_default()
            .insert(edge.target.as_str());
        neighbors
            .entry(edge.target.as_str())
            .or_default()
            .insert(edge.source.as_str());
    }

    let mut statements_by_module: FxHashMap<String, usize> = FxHashMap::default();
    let mut functions_by_symbol: FxHashMap<&str, usize> = FxHashMap::default();
    for func in &report.local_complexity.functions {
        let module = strip_package_prefix(&func.file, &prefix).to_owned();
        *statements_by_module.entry(module).or_insert(0) += func.metrics.statements;
        if let Some(owner) = func.owner_symbol_id.as_deref() {
            *functions_by_symbol.entry(owner).or_insert(0) += 1;
        }
    }

    let mut bare_namespace_sites = 0usize;
    let mut bare_namespace_targets: FxHashSet<String> = FxHashSet::default();
    for site in &report.imports {
        if site.kind != PackageLocalImportKind::Namespace || site.members.is_some() {
            continue;
        }
        if site.scope != PackageLocalImportScope::Internal {
            continue;
        }
        let Some(target_raw) = site.target_module.as_deref() else {
            continue;
        };
        let source = strip_package_prefix(&site.source_module, &prefix);
        let target = strip_package_prefix(target_raw, &prefix);
        if source == target {
            continue;
        }
        let source_primary = module_by_id.get(source).is_some_and(|m| m.primary);
        let target_primary = module_by_id.get(target).is_some_and(|m| m.primary);
        if !(source_primary && target_primary) {
            continue;
        }
        bare_namespace_sites += 1;
        bare_namespace_targets.insert(target.to_owned());
    }

    let mut unresolved_default_import_sites = 0usize;
    for edge in topology.edges.iter().filter(|e| e.primary) {
        for sym in &edge.symbols {
            if sym.name == "default" && sym.symbol_id.is_none() {
                unresolved_default_import_sites += sym.import_sites;
            }
        }
    }

    let ctx = LocalityContext {
        topology,
        policy,
        module_by_id,
        directory_by_id,
        symbol_by_id,
        roles_of,
        neighbors,
        statements_by_module,
        functions_by_symbol,
        bare_namespace_targets,
        seed_kinds: seed_kinds.iter().map(String::as_str).collect(),
        lineages,
    };

    let findings: Vec<SymbolLocalityFinding> = topology
        .consumed_surface
        .iter()
        .filter_map(|consumed| ctx.evaluate_consumed(consumed))
        .collect();

    let mut by_declaration_shape: BTreeMap<DeclarationShape, usize> = DeclarationShape::ALL
        .iter()
        .copied()
        .map(|k| (k, 0))
        .collect();
    let mut by_distribution: BTreeMap<SymbolDistributionShape, usize> =
        SymbolDistributionShape::ALL
            .iter()
            .copied()
            .map(|k| (k, 0))
            .collect();
    let mut by_placement: BTreeMap<DeclarationPlacement, usize> = DeclarationPlacement::ALL
        .iter()
        .copied()
        .map(|k| (k, 0))
        .collect();
    let mut by_usage: BTreeMap<SymbolUsage, usize> =
        SymbolUsage::ALL.iter().copied().map(|k| (k, 0)).collect();
    let mut limitations_count: BTreeMap<SymbolLocalityLimitation, usize> =
        SymbolLocalityLimitation::ALL
            .iter()
            .copied()
            .map(|k| (k, 0))
            .collect();

    for finding in &findings {
        *by_distribution.entry(finding.distribution).or_insert(0) += 1;
        *by_placement.entry(finding.placement).or_insert(0) += 1;
        *by_usage.entry(finding.usage).or_insert(0) += 1;
        *by_declaration_shape
            .entry(finding.behavior.declaration_shape)
            .or_insert(0) += 1;
        for &lim in &finding.limitations {
            *limitations_count.entry(lim).or_insert(0) += 1;
        }
    }

    let consumer_modules_vals: Vec<usize> = findings.iter().map(|f| f.consumers.modules).collect();
    let consumer_dirs_vals: Vec<usize> = findings.iter().map(|f| f.consumers.directories).collect();
    let consumer_regions_vals: Vec<usize> = findings.iter().map(|f| f.consumers.regions).collect();
    let top_region_share_vals: Vec<usize> = findings
        .iter()
        .map(|f| (f.top_region.share * 100.0).round() as usize)
        .collect();

    let summary = SymbolLocalitySummary {
        anonymous_default_exports: report
            .default_exports
            .iter()
            .filter(|e| e.symbol_id.is_none())
            .count(),
        bare_namespace_sites,
        behavior_disagrees_with_usage: findings
            .iter()
            .filter(|f| f.behavior.agrees_with_usage == Some(false))
            .count(),
        by_declaration_shape,
        by_distribution,
        by_placement,
        by_usage,
        concept_seeds: findings.iter().filter(|f| f.concept_seed).count(),
        cross_seam_symbols: findings
            .iter()
            .filter(|f| !f.seams.crossed.is_empty())
            .count(),
        distributions: SymbolLocalityDistributions {
            consumer_modules: internal_distribution(&consumer_modules_vals),
            consumer_directories: internal_distribution(&consumer_dirs_vals),
            consumer_regions: internal_distribution(&consumer_regions_vals),
            top_region_share: internal_distribution(&top_region_share_vals),
        },
        limitations: limitations_count,
        package_public: findings.iter().filter(|f| f.package_public).count(),
        symbols: findings.len(),
        unresolved_default_import_sites,
    };

    SymbolLocalityReport {
        limitations: vec![
            "intra-module usage is not measured: a symbol used only in its declaring module has no finding".to_owned(),
            "consumer-side concept evidence sits in the local report's participation index and is not folded into findings; only the declaration's seed kind is read here".to_owned(),
            "binding occurrences are syntactic identifier counts, not checker-resolved references".to_owned(),
        ],
        package: topology.package.clone(),
        policy: SymbolLocalityReportPolicy {
            common_scope: "deepest common consumer directory; the region when that directory is the root or a technical root; the package across regions".to_owned(),
            dominance_denominator: "consumer modules".to_owned(),
            dominant_share_threshold: policy.dominant_share_threshold,
            minimum_consumers: policy.minimum_consumers,
            significant_share_threshold: policy.significant_share_threshold,
            technical_roots: topology.policy.technical_roots.clone(),
        },
        schema_version: SYMBOL_LOCALITY_SCHEMA_VERSION,
        scopes,
        summary,
        symbols: findings,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::policy::{ExtractionPolicy, InternalTopologyPolicy};
    use crate::discovery::FileKind;
    use crate::internals::topology::{
        PackageLocalComplexity, PackageLocalFunction, PackageLocalFunctionMetrics,
        PackageLocalIdentity, PackageLocalImport, PackageLocalSourceFile, SymbolKind,
        analyze_internal_package_topology,
    };

    #[test]
    fn classifies_directory_localized_and_cross_region_symbols() {
        let report = PackageLocalReport {
            package: PackageLocalIdentity {
                name: Some("@test/loc".into()),
                path: "loc".into(),
            },
            sources: vec![
                PackageLocalSourceFile {
                    path: "loc/src/auth/model.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "loc/src/auth/login.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "loc/src/auth/logout.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "loc/src/billing/invoice.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "loc/src/billing/charge.ts".into(),
                    kind: FileKind::Source,
                },
            ],
            symbols: vec![
                PackageLocalSymbol {
                    id: "sym:User".into(),
                    name: "User".into(),
                    kind: SymbolKind::Interface,
                    declaration_file: "loc/src/auth/model.ts".into(),
                    exported: true,
                    package_public: true,
                    start_line: 1,
                },
                PackageLocalSymbol {
                    id: "sym:BillHelper".into(),
                    name: "BillHelper".into(),
                    kind: SymbolKind::Function,
                    declaration_file: "loc/src/auth/model.ts".into(),
                    exported: true,
                    package_public: false,
                    start_line: 10,
                },
            ],
            imports: vec![
                PackageLocalImport {
                    source_module: "loc/src/auth/login.ts".into(),
                    target_module: Some("loc/src/auth/model.ts".into()),
                    specifier: "./model".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Type,
                    imported_name: Some("User".into()),
                    local_name: Some("User".into()),
                    type_only: true,
                    binding_occurrences: Some(2),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "loc/src/auth/logout.ts".into(),
                    target_module: Some("loc/src/auth/model.ts".into()),
                    specifier: "./model".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Type,
                    imported_name: Some("User".into()),
                    local_name: Some("User".into()),
                    type_only: true,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "loc/src/billing/invoice.ts".into(),
                    target_module: Some("loc/src/auth/model.ts".into()),
                    specifier: "../auth/model".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Named,
                    imported_name: Some("BillHelper".into()),
                    local_name: Some("BillHelper".into()),
                    type_only: false,
                    binding_occurrences: Some(3),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "loc/src/billing/charge.ts".into(),
                    target_module: Some("loc/src/auth/model.ts".into()),
                    specifier: "../auth/model".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Named,
                    imported_name: Some("BillHelper".into()),
                    local_name: Some("BillHelper".into()),
                    type_only: false,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
            ],
            local_complexity: PackageLocalComplexity {
                functions: vec![
                    PackageLocalFunction {
                        file: "loc/src/auth/model.ts".into(),
                        owner_symbol_id: Some("sym:BillHelper".into()),
                        metrics: PackageLocalFunctionMetrics { statements: 5 },
                    },
                    PackageLocalFunction {
                        file: "loc/src/billing/invoice.ts".into(),
                        owner_symbol_id: None,
                        metrics: PackageLocalFunctionMetrics { statements: 12 },
                    },
                ],
            },
            ..Default::default()
        };

        let topo = analyze_internal_package_topology(&report, &InternalTopologyPolicy::default());
        let loc = analyze_symbol_locality(
            &report,
            &topo,
            &InternalLocalityPolicy::default(),
            &ExtractionPolicy::default().seed_kinds,
        );

        assert_eq!(loc.schema_version, SYMBOL_LOCALITY_SCHEMA_VERSION);
        assert_eq!(loc.summary.symbols, 2);
        assert_eq!(loc.summary.package_public, 1);
        assert_eq!(loc.summary.concept_seeds, 1);

        let user = loc
            .symbols
            .iter()
            .find(|f| f.symbol_id == "sym:User")
            .expect("User finding");
        assert_eq!(
            user.distribution,
            SymbolDistributionShape::DirectoryLocalized
        );
        assert_eq!(user.placement, DeclarationPlacement::Aligned);
        assert_eq!(user.usage, SymbolUsage::Type);
        assert_eq!(user.behavior.declaration_shape, DeclarationShape::Contract);
        assert!(user.concept_seed);
        assert_eq!(user.evidence, SymbolLocalityEvidence::Complete);

        let helper = loc
            .symbols
            .iter()
            .find(|f| f.symbol_id == "sym:BillHelper")
            .expect("BillHelper finding");
        assert_eq!(
            helper.distribution,
            SymbolDistributionShape::DirectoryLocalized
        );
        assert_eq!(helper.placement, DeclarationPlacement::CrossRegion);
        assert_eq!(helper.usage, SymbolUsage::Value);
        assert_eq!(
            helper.behavior.declaration_shape,
            DeclarationShape::Behavior
        );
        assert_eq!(helper.seams.crossed, vec!["billing→auth"]);
        assert_eq!(helper.behavior.agrees_with_usage, Some(true));
    }

    #[test]
    fn resolves_deep_directory_lineages_past_1025_levels() {
        let nested_segments: Vec<String> = (0..1030).map(|i| format!("d{i}")).collect();
        let deep_dir = format!("src/{}", nested_segments.join("/"));
        let model_path = "deep/src/model.ts".to_owned();
        let consumer_a = format!("deep/{deep_dir}/a.ts");
        let consumer_b = format!("deep/{deep_dir}/b.ts");

        let report = PackageLocalReport {
            package: PackageLocalIdentity {
                name: Some("@test/deep".into()),
                path: "deep".into(),
            },
            sources: vec![
                PackageLocalSourceFile {
                    path: model_path.clone(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: consumer_a.clone(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: consumer_b.clone(),
                    kind: FileKind::Source,
                },
            ],
            symbols: vec![PackageLocalSymbol {
                id: "sym:DeepType".into(),
                name: "DeepType".into(),
                kind: SymbolKind::Interface,
                declaration_file: model_path.clone(),
                exported: true,
                package_public: false,
                start_line: 1,
            }],
            imports: vec![
                PackageLocalImport {
                    source_module: consumer_a,
                    target_module: Some(model_path.clone()),
                    specifier: "./model".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Type,
                    imported_name: Some("DeepType".into()),
                    local_name: Some("DeepType".into()),
                    type_only: true,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: consumer_b,
                    target_module: Some(model_path),
                    specifier: "./model".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Type,
                    imported_name: Some("DeepType".into()),
                    local_name: Some("DeepType".into()),
                    type_only: true,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
            ],
            ..Default::default()
        };

        let topo = analyze_internal_package_topology(&report, &InternalTopologyPolicy::default());
        let loc = analyze_symbol_locality(
            &report,
            &topo,
            &InternalLocalityPolicy::default(),
            &ExtractionPolicy::default().seed_kinds,
        );

        let finding = loc
            .symbols
            .iter()
            .find(|f| f.symbol_id == "sym:DeepType")
            .expect("DeepType finding");
        assert_eq!(finding.common_directory.path, deep_dir);
        assert_eq!(finding.common_directory.depth, 1031);
        assert_eq!(
            finding.directory_relationship,
            DirectoryRelationship::Ancestor
        );
        assert_eq!(
            finding.placement,
            DeclarationPlacement::BroaderThanConsumers
        );
    }

    #[test]
    fn classifies_split_and_narrower_than_consumers_placements() {
        let report = PackageLocalReport {
            package: PackageLocalIdentity {
                name: Some("@test/placements".into()),
                path: "pkg".into(),
            },
            sources: vec![
                PackageLocalSourceFile {
                    path: "pkg/src/auth/sub/model.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "pkg/src/auth/a.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "pkg/src/auth/b.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "pkg/src/auth/c.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "pkg/src/billing/d.ts".into(),
                    kind: FileKind::Source,
                },
            ],
            symbols: vec![
                PackageLocalSymbol {
                    id: "sym:SplitSym".into(),
                    name: "SplitSym".into(),
                    kind: SymbolKind::Interface,
                    declaration_file: "pkg/src/auth/sub/model.ts".into(),
                    exported: true,
                    package_public: false,
                    start_line: 1,
                },
                PackageLocalSymbol {
                    id: "sym:NarrowSym".into(),
                    name: "NarrowSym".into(),
                    kind: SymbolKind::Interface,
                    declaration_file: "pkg/src/auth/sub/model.ts".into(),
                    exported: true,
                    package_public: false,
                    start_line: 5,
                },
            ],
            imports: vec![
                PackageLocalImport {
                    source_module: "pkg/src/auth/a.ts".into(),
                    target_module: Some("pkg/src/auth/sub/model.ts".into()),
                    specifier: "./sub/model".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Type,
                    imported_name: Some("SplitSym".into()),
                    local_name: Some("SplitSym".into()),
                    type_only: true,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "pkg/src/billing/d.ts".into(),
                    target_module: Some("pkg/src/auth/sub/model.ts".into()),
                    specifier: "../auth/sub/model".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Type,
                    imported_name: Some("SplitSym".into()),
                    local_name: Some("SplitSym".into()),
                    type_only: true,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "pkg/src/auth/a.ts".into(),
                    target_module: Some("pkg/src/auth/sub/model.ts".into()),
                    specifier: "./sub/model".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Type,
                    imported_name: Some("NarrowSym".into()),
                    local_name: Some("NarrowSym".into()),
                    type_only: true,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "pkg/src/auth/b.ts".into(),
                    target_module: Some("pkg/src/auth/sub/model.ts".into()),
                    specifier: "./sub/model".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Type,
                    imported_name: Some("NarrowSym".into()),
                    local_name: Some("NarrowSym".into()),
                    type_only: true,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "pkg/src/auth/c.ts".into(),
                    target_module: Some("pkg/src/auth/sub/model.ts".into()),
                    specifier: "./sub/model".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Type,
                    imported_name: Some("NarrowSym".into()),
                    local_name: Some("NarrowSym".into()),
                    type_only: true,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "pkg/src/billing/d.ts".into(),
                    target_module: Some("pkg/src/auth/sub/model.ts".into()),
                    specifier: "../auth/sub/model".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Type,
                    imported_name: Some("NarrowSym".into()),
                    local_name: Some("NarrowSym".into()),
                    type_only: true,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
            ],
            ..Default::default()
        };

        let topo = analyze_internal_package_topology(&report, &InternalTopologyPolicy::default());
        let loc = analyze_symbol_locality(
            &report,
            &topo,
            &InternalLocalityPolicy::default(),
            &ExtractionPolicy::default().seed_kinds,
        );

        let split = loc
            .symbols
            .iter()
            .find(|f| f.symbol_id == "sym:SplitSym")
            .expect("SplitSym finding");
        assert_eq!(split.distribution, SymbolDistributionShape::MultiRegion);
        assert_eq!(split.placement, DeclarationPlacement::Split);

        let narrow = loc
            .symbols
            .iter()
            .find(|f| f.symbol_id == "sym:NarrowSym")
            .expect("NarrowSym finding");
        assert_eq!(narrow.distribution, SymbolDistributionShape::MultiRegion);
        assert_eq!(
            narrow.directory_relationship,
            DirectoryRelationship::Descendant
        );
        assert_eq!(
            narrow.placement,
            DeclarationPlacement::NarrowerThanConsumers
        );
    }
}
