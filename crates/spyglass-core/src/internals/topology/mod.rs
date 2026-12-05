mod cycles;
mod directories;
mod input;
mod layers;
mod regions;
mod roles;
mod types;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::config::policy::InternalTopologyPolicy;
use crate::discovery::{FileKind, ModuleRole, ModuleRoleKind};
use crate::ordering::js_locale_compare;
use crate::surface::gravity::{DirectedGraph, articulation_points, condense, longest_path_lengths};

use cycles::{build_cycles, collect_cyclic_components};
use directories::build_directories_and_edges;
use input::build_module_edges;
use layers::{build_consumed_surface, build_layers};
use regions::build_regions_and_seams;
use roles::{TopologySummaryInputs, assign_module_roles, build_topology_summary};

pub use directories::path_region_of;
pub(crate) use directories::{
    ROOT_DIRECTORY, directory_of, is_directory_above_regions, package_prefix, strip_package_prefix,
};
pub use input::*;
pub use types::*;

#[must_use]
pub fn analyze_internal_package_topology(
    report: &PackageLocalReport,
    policy: &InternalTopologyPolicy,
) -> InternalPackageTopology {
    analyze_internal_package_topology_with_limit(report, policy, DEFAULT_TOPOLOGY_TOP_SYMBOLS)
}

#[must_use]
pub fn analyze_internal_package_topology_with_limit(
    report: &PackageLocalReport,
    policy: &InternalTopologyPolicy,
    top_symbols_limit: usize,
) -> InternalPackageTopology {
    let prefix = package_prefix(&report.package.path);

    let mut kind_of: FxHashMap<String, FileKind> = FxHashMap::default();
    for file in &report.sources {
        kind_of.insert(
            strip_package_prefix(&file.path, &prefix).to_owned(),
            file.kind,
        );
    }
    let mut module_ids: Vec<String> = kind_of.keys().cloned().collect();
    module_ids.sort_by(|a, b| js_locale_compare(a, b));

    let is_primary = |module: &str| kind_of.get(module) == Some(&FileKind::Source);
    let region_of_module =
        |module: &str| path_region_of(directory_of(module), &policy.technical_roots).to_owned();

    let mut declared_count: FxHashMap<String, usize> = FxHashMap::default();
    let mut exported_count: FxHashMap<String, usize> = FxHashMap::default();
    let mut symbol_by_id: FxHashMap<&str, &PackageLocalSymbol> = FxHashMap::default();
    for symbol in &report.symbols {
        let module = strip_package_prefix(&symbol.declaration_file, &prefix).to_owned();
        *declared_count.entry(module.clone()).or_insert(0) += 1;
        if symbol.exported {
            *exported_count.entry(module).or_insert(0) += 1;
        }
        symbol_by_id.insert(symbol.id.as_str(), symbol);
    }

    let resolved = build_module_edges(report, &prefix, &kind_of, &policy.technical_roots);
    let edges = resolved.edges;
    let self_imports = resolved.self_imports;
    let external_specifiers = resolved.external_specifiers;

    let primary_modules: Vec<String> = module_ids
        .iter()
        .filter(|id| is_primary(id))
        .cloned()
        .collect();

    let graph = DirectedGraph::new(
        primary_modules.iter().map(String::as_str),
        edges
            .iter()
            .filter(|e| e.primary)
            .map(|e| (e.source.as_str(), e.target.as_str())),
    );
    let condensation = condense(&graph);
    let layer_of = longest_path_lengths(&condensation.dag, false);
    let art = articulation_points(&graph);

    let mut incoming_sites: FxHashMap<&str, usize> = FxHashMap::default();
    let mut outgoing_sites: FxHashMap<&str, usize> = FxHashMap::default();
    let mut consumed_names: FxHashMap<&str, FxHashSet<&str>> = FxHashMap::default();
    let mut context_consumers: FxHashMap<&str, FxHashSet<&str>> = FxHashMap::default();

    for edge in &edges {
        if edge.primary {
            *incoming_sites.entry(edge.target.as_str()).or_insert(0) += edge.import_sites;
            *outgoing_sites.entry(edge.source.as_str()).or_insert(0) += edge.import_sites;
            let names = consumed_names.entry(edge.source.as_str()).or_default();
            for sym in &edge.symbols {
                names.insert(sym.name.as_str());
            }
        } else if is_primary(&edge.target) && !is_primary(&edge.source) {
            context_consumers
                .entry(edge.target.as_str())
                .or_default()
                .insert(edge.source.as_str());
        }
    }

    let consumed_surface = build_consumed_surface(&edges, &symbol_by_id, &policy.technical_roots);

    let mut provided_by_module: FxHashMap<&str, FxHashSet<&str>> = FxHashMap::default();
    let mut consumers_by_module: FxHashMap<&str, FxHashSet<&str>> = FxHashMap::default();
    for symbol in &consumed_surface {
        provided_by_module
            .entry(symbol.declaration_module.as_str())
            .or_default()
            .insert(symbol.symbol_id.as_str());
        let set = consumers_by_module
            .entry(symbol.declaration_module.as_str())
            .or_default();
        for consumer in &symbol.consumers {
            set.insert(consumer.module.as_str());
        }
    }

    let (cyclic_components, cycle_ids) = collect_cyclic_components(&condensation);

    let default_role = ModuleRole {
        entrypoint: false,
        kind: ModuleRoleKind::Internal,
        own_declarations: 0,
        re_exports: 0,
    };

    let modules: Vec<InternalModuleNode> = module_ids
        .iter()
        .map(|id| {
            let primary = is_primary(id);
            let component = condensation.component_of.get(id);
            let layer = if primary {
                component.map(|comp| layer_of.get(comp).copied().unwrap_or(0))
            } else {
                None
            };
            let full_key = format!("{prefix}{id}");
            let syntactic_role = report
                .module_roles
                .get(&full_key)
                .copied()
                .unwrap_or(default_role);
            InternalModuleNode {
                consumed_symbols: consumed_names.get(id.as_str()).map_or(0, FxHashSet::len),
                context_fan_in: context_consumers.get(id.as_str()).map_or(0, FxHashSet::len),
                cycle: cycle_ids.get(id).cloned(),
                declared_symbols: declared_count.get(id).copied().unwrap_or(0),
                directory: directory_of(id).to_owned(),
                exported_symbols: exported_count.get(id).copied().unwrap_or(0),
                external_fan_out: external_specifiers.get(id).map_or(0, FxHashSet::len),
                fan_in: graph.fan_in(id),
                fan_out: graph.fan_out(id),
                file_kind: kind_of.get(id).copied().unwrap_or(FileKind::Other),
                id: id.clone(),
                incoming_import_sites: incoming_sites.get(id.as_str()).copied().unwrap_or(0),
                layer,
                outgoing_import_sites: outgoing_sites.get(id.as_str()).copied().unwrap_or(0),
                primary,
                provided_symbols: provided_by_module
                    .get(id.as_str())
                    .map_or(0, FxHashSet::len),
                region: region_of_module(id),
                symbol_consumers: consumers_by_module
                    .get(id.as_str())
                    .map_or(0, FxHashSet::len),
                syntactic_role,
            }
        })
        .collect();

    let module_by_id: FxHashMap<&str, &InternalModuleNode> =
        modules.iter().map(|m| (m.id.as_str(), m)).collect();

    let (directories, directory_edges) =
        build_directories_and_edges(&module_ids, &edges, &policy.technical_roots);
    let (regions, seams) = build_regions_and_seams(
        &module_ids,
        &kind_of,
        &module_by_id,
        &edges,
        &policy.technical_roots,
    );
    let cycles = build_cycles(
        &cyclic_components,
        &cycle_ids,
        &edges,
        &policy.technical_roots,
        top_symbols_limit,
    );
    let layers = build_layers(&modules);
    let role_result = assign_module_roles(&primary_modules, &module_by_id, &art, policy);

    let summary = build_topology_summary(&TopologySummaryInputs {
        kind_of: &kind_of,
        primary_modules: &primary_modules,
        modules: &modules,
        edges: &edges,
        directories: &directories,
        regions: &regions,
        seams: &seams,
        cycles: &cycles,
        layers: &layers,
        role_result: &role_result,
        self_imports: &self_imports,
        weak_components: art.weak_components,
    });

    InternalPackageTopology {
        consumed_surface,
        cycles,
        directories,
        directory_edges,
        edges,
        layers,
        modules,
        package: InternalPackageRef {
            id: report
                .package
                .name
                .clone()
                .unwrap_or_else(|| report.package.path.clone()),
            root: report.package.path.clone(),
        },
        policy: InternalTopologyReportPolicy {
            high_fan: InternalTopologyHighFanPolicy {
                percentile: policy.high_fan_percentile,
                minimum: policy.high_fan_minimum,
            },
            layer: "longest primary dependency chain to a sink on the SCC condensation".to_owned(),
            primary_edge: "both endpoints source-kind".to_owned(),
            structural_connectivity: "undirected-projection".to_owned(),
            technical_roots: policy.technical_roots.clone(),
        },
        regions,
        roles: role_result.roles,
        schema_version: INTERNAL_PACKAGE_TOPOLOGY_SCHEMA_VERSION,
        seams,
        self_imports,
        summary,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;

    #[test]
    fn derives_path_regions_and_module_roles() {
        let roots = vec!["src".into(), "lib".into()];
        assert_eq!(path_region_of("src/auth/oauth", &roots), "auth");
        assert_eq!(path_region_of("src", &roots), ".");
        assert_eq!(path_region_of("utils", &roots), "utils");

        let mut module_roles = BTreeMap::new();
        module_roles.insert(
            "pkg/src/index.ts".to_owned(),
            ModuleRole {
                entrypoint: true,
                kind: ModuleRoleKind::Aggregator,
                own_declarations: 0,
                re_exports: 1,
            },
        );
        let report = PackageLocalReport {
            package: PackageLocalIdentity {
                name: Some("@test/roles".into()),
                path: "pkg".into(),
            },
            sources: vec![
                PackageLocalSourceFile {
                    path: "pkg/src/index.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "pkg/src/core.ts".into(),
                    kind: FileKind::Source,
                },
            ],
            imports: vec![PackageLocalImport {
                source_module: "pkg/src/index.ts".into(),
                target_module: Some("pkg/src/core.ts".into()),
                specifier: "./core".into(),
                scope: PackageLocalImportScope::Internal,
                kind: PackageLocalImportKind::ReExport,
                imported_name: Some("core".into()),
                local_name: Some("core".into()),
                type_only: false,
                binding_occurrences: Some(0),
                members: None,
                uses: None,
            }],
            module_roles,
            ..Default::default()
        };

        let topo = analyze_internal_package_topology(&report, &InternalTopologyPolicy::default());
        assert_eq!(topo.summary.high_fan_cutoff.fan_in, 3);
        let core = topo.roles.iter().find(|m| m.module == "src/core.ts");
        assert!(
            core.is_some_and(|m| m.roles.contains(&InternalModuleRole::DependencySink)
                && m.roles.contains(&InternalModuleRole::Satellite))
        );
    }

    #[test]
    fn preserves_locale_vs_byte_ordering_for_mixed_case_and_underscores() {
        let report = PackageLocalReport {
            package: PackageLocalIdentity {
                name: Some("@test/order".into()),
                path: "pkg".into(),
            },
            sources: vec![
                PackageLocalSourceFile {
                    path: "pkg/src/Beta.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "pkg/src/_helper.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "pkg/src/alpha.ts".into(),
                    kind: FileKind::Source,
                },
            ],
            ..Default::default()
        };

        let topo = analyze_internal_package_topology(&report, &InternalTopologyPolicy::default());
        let module_ids: Vec<&str> = topo.modules.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(
            module_ids,
            vec!["src/_helper.ts", "src/alpha.ts", "src/Beta.ts"]
        );
        let src_dir = topo
            .directories
            .iter()
            .find(|d| d.id == "src")
            .expect("src directory");
        assert_eq!(
            src_dir.direct_modules,
            vec!["src/Beta.ts", "src/_helper.ts", "src/alpha.ts"]
        );
    }

    #[test]
    fn analyzes_full_topology_seams_cycles_and_mediated_surface() {
        let mut module_roles = BTreeMap::new();
        module_roles.insert(
            "pkg/src/shared/index.ts".to_owned(),
            ModuleRole {
                entrypoint: false,
                kind: ModuleRoleKind::Aggregator,
                own_declarations: 0,
                re_exports: 1,
            },
        );
        let report = PackageLocalReport {
            package: PackageLocalIdentity {
                name: Some("@test/pkg".into()),
                path: "pkg".into(),
            },
            sources: vec![
                PackageLocalSourceFile {
                    path: "pkg/src/auth/login.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "pkg/src/auth/session.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "pkg/src/shared/index.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "pkg/src/shared/token.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "pkg/src/auth/login.test.ts".into(),
                    kind: FileKind::Test,
                },
            ],
            symbols: vec![
                PackageLocalSymbol {
                    id: "sym:Token".into(),
                    name: "Token".into(),
                    kind: SymbolKind::Interface,
                    declaration_file: "pkg/src/shared/token.ts".into(),
                    exported: true,
                    package_public: true,
                    start_line: 1,
                },
                PackageLocalSymbol {
                    id: "sym:login".into(),
                    name: "login".into(),
                    kind: SymbolKind::Function,
                    declaration_file: "pkg/src/auth/login.ts".into(),
                    exported: true,
                    package_public: false,
                    start_line: 1,
                },
                PackageLocalSymbol {
                    id: "sym:session".into(),
                    name: "session".into(),
                    kind: SymbolKind::Function,
                    declaration_file: "pkg/src/auth/session.ts".into(),
                    exported: true,
                    package_public: false,
                    start_line: 1,
                },
            ],
            imports: vec![
                PackageLocalImport {
                    source_module: "pkg/src/shared/index.ts".into(),
                    target_module: Some("pkg/src/shared/token.ts".into()),
                    specifier: "./token".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::ReExport,
                    imported_name: Some("Token".into()),
                    local_name: Some("Token".into()),
                    type_only: true,
                    binding_occurrences: Some(0),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "pkg/src/auth/login.ts".into(),
                    target_module: Some("pkg/src/shared/index.ts".into()),
                    specifier: "../shared".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Named,
                    imported_name: Some("Token".into()),
                    local_name: Some("Token".into()),
                    type_only: true,
                    binding_occurrences: Some(3),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "pkg/src/auth/login.ts".into(),
                    target_module: Some("pkg/src/auth/session.ts".into()),
                    specifier: "./session".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Named,
                    imported_name: Some("session".into()),
                    local_name: Some("session".into()),
                    type_only: false,
                    binding_occurrences: Some(2),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "pkg/src/auth/session.ts".into(),
                    target_module: Some("pkg/src/auth/login.ts".into()),
                    specifier: "./login".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Named,
                    imported_name: Some("login".into()),
                    local_name: Some("login".into()),
                    type_only: false,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "pkg/src/auth/login.test.ts".into(),
                    target_module: Some("pkg/src/auth/login.ts".into()),
                    specifier: "./login".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Named,
                    imported_name: Some("login".into()),
                    local_name: Some("login".into()),
                    type_only: false,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
            ],
            module_roles,
            ..Default::default()
        };

        let topo = analyze_internal_package_topology(&report, &InternalTopologyPolicy::default());
        assert_eq!(
            topo.schema_version,
            INTERNAL_PACKAGE_TOPOLOGY_SCHEMA_VERSION
        );
        assert_eq!(topo.package.id, "@test/pkg");
        assert_eq!(topo.summary.primary_modules, 4);
        assert_eq!(topo.summary.cycles, 1);
        assert_eq!(topo.cycles[0].scope, InternalCycleScope::Directory);
        assert_eq!(
            topo.cycles[0].modules,
            vec!["src/auth/login.ts", "src/auth/session.ts"]
        );

        assert_eq!(topo.seams.len(), 1);
        let seam = &topo.seams[0];
        assert_eq!(seam.from, "auth");
        assert_eq!(seam.to, "shared");
        assert_eq!(seam.module_edges, 1);
        assert!((seam.aggregator_target_share - 1.0).abs() < 1e-12);
        assert_eq!(
            seam.top_symbol.as_ref().map(|s| s.name.as_str()),
            Some("Token")
        );

        let token = topo
            .consumed_surface
            .iter()
            .find(|s| s.symbol_id == "sym:Token");
        let token = token.expect("Token should be in consumed_surface");
        assert_eq!(token.declaration_module, "src/shared/token.ts");
        assert_eq!(token.consumers.len(), 1);
        assert_eq!(
            token.consumers[0].via.as_deref(),
            Some("src/shared/index.ts")
        );
        assert_eq!(token.consumers[0].binding_occurrences, 3);

        let login = topo
            .modules
            .iter()
            .find(|m| m.id == "src/auth/login.ts")
            .expect("login");
        assert_eq!(login.context_fan_in, 1);
        assert_eq!(topo.summary.context_edges_by_kind[&FileKind::Test], 1);

        let provided_count = topo
            .consumed_surface
            .iter()
            .filter(|s| s.declaration_module == "src/shared/token.ts")
            .count();
        assert_eq!(provided_count, 1);
    }
}
