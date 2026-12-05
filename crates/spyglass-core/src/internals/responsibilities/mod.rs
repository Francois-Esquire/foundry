mod evidence;
mod grouping;
mod regions;
mod relations;
mod types;

use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::internals::locality::{
    DeclarationPlacement, SymbolDistributionShape, SymbolLocalityFinding, SymbolLocalityReport,
};
use crate::internals::topology::{
    InternalDirectoryNode, InternalModuleEdge, InternalModuleNode, InternalModuleRole,
    InternalPackageTopology, PackageLocalConceptSeed, PackageLocalReport, ROOT_DIRECTORY,
    is_directory_above_regions, package_prefix, strip_package_prefix,
};
use crate::ordering::js_locale_compare;

use evidence::{SummaryInputs, build_module_evidence, build_summary, build_symbol_contexts};
use grouping::run_grouping;
use regions::{RegionIndexes, build_regions};
use relations::{build_path_seams, build_region_cycles, build_relationships};
use types::CONNECTOR_ROLES;

pub use types::*;

pub(super) struct ResponsibilityContext<'a> {
    pub(super) report: &'a PackageLocalReport,
    pub(super) topology: &'a InternalPackageTopology,
    pub(super) locality: &'a SymbolLocalityReport,
    pub(super) prefix: String,
    pub(super) module_by_id: FxHashMap<&'a str, &'a InternalModuleNode>,
    pub(super) directory_by_id: FxHashMap<&'a str, &'a InternalDirectoryNode>,
    pub(super) roles_of: FxHashMap<&'a str, &'a [InternalModuleRole]>,
    pub(super) finding_by_id: FxHashMap<&'a str, &'a SymbolLocalityFinding>,
    pub(super) seed_by_id: FxHashMap<&'a str, &'a PackageLocalConceptSeed>,
    pub(super) primary_modules: Vec<&'a str>,
    pub(super) primary_set: FxHashSet<&'a str>,
    pub(super) primary_edges: Vec<&'a InternalModuleEdge>,
    pub(super) cutoff: usize,
}

impl<'a> ResponsibilityContext<'a> {
    fn new(
        report: &'a PackageLocalReport,
        topology: &'a InternalPackageTopology,
        locality: &'a SymbolLocalityReport,
    ) -> Self {
        let prefix = package_prefix(&report.package.path);
        let module_by_id: FxHashMap<&'a str, &'a InternalModuleNode> = topology
            .modules
            .iter()
            .map(|m| (m.id.as_str(), m))
            .collect();
        let directory_by_id: FxHashMap<&'a str, &'a InternalDirectoryNode> = topology
            .directories
            .iter()
            .map(|d| (d.id.as_str(), d))
            .collect();
        let roles_of: FxHashMap<&'a str, &'a [InternalModuleRole]> = topology
            .roles
            .iter()
            .map(|r| (r.module.as_str(), r.roles.as_slice()))
            .collect();
        let finding_by_id: FxHashMap<&'a str, &'a SymbolLocalityFinding> = locality
            .symbols
            .iter()
            .map(|f| (f.symbol_id.as_str(), f))
            .collect();
        let seed_by_id: FxHashMap<&'a str, &'a PackageLocalConceptSeed> = report
            .concept_seeds
            .iter()
            .map(|s| (s.id.as_str(), s))
            .collect();

        let mut primary_modules: Vec<&'a str> = topology
            .modules
            .iter()
            .filter(|m| m.primary)
            .map(|m| m.id.as_str())
            .collect();
        primary_modules.sort_by(|a, b| js_locale_compare(a, b));
        let primary_set: FxHashSet<&'a str> = primary_modules.iter().copied().collect();
        let primary_edges: Vec<&'a InternalModuleEdge> =
            topology.edges.iter().filter(|e| e.primary).collect();
        let cutoff = topology.summary.high_fan_cutoff.fan_in;

        Self {
            report,
            topology,
            locality,
            prefix,
            module_by_id,
            directory_by_id,
            roles_of,
            finding_by_id,
            seed_by_id,
            primary_modules,
            primary_set,
            primary_edges,
            cutoff,
        }
    }

    pub(super) fn above_regions(&self, directory: &str) -> bool {
        is_directory_above_regions(
            self.directory_by_id.get(directory).copied(),
            directory,
            &self.topology.policy.technical_roots,
            true,
        )
    }

    pub(super) fn directory_of(&self, module: &str) -> &'a str {
        self.module_by_id
            .get(module)
            .copied()
            .map_or(ROOT_DIRECTORY, |m| m.directory.as_str())
    }

    pub(super) fn path_region_of_mod(&self, module: &str) -> &'a str {
        self.module_by_id
            .get(module)
            .copied()
            .map_or(ROOT_DIRECTORY, |m| m.region.as_str())
    }

    pub(super) fn is_connector(&self, module: &str) -> bool {
        self.roles_of
            .get(module)
            .is_some_and(|roles| roles.iter().any(|r| CONNECTOR_ROLES.contains(r)))
    }

    pub(super) fn localized_finding(
        &self,
        symbol_id: Option<&str>,
    ) -> Option<&'a SymbolLocalityFinding> {
        let id = symbol_id?;
        let finding = *self.finding_by_id.get(id)?;
        if finding.distribution != SymbolDistributionShape::PackageDistributed
            && finding.placement != DeclarationPlacement::Split
            && finding.consumers.modules < self.cutoff
        {
            Some(finding)
        } else {
            None
        }
    }

    pub(super) fn seed_module(&self, concept_id: &str) -> Option<String> {
        self.seed_by_id
            .get(concept_id)
            .map(|s| strip_package_prefix(&s.file, &self.prefix).to_owned())
    }
}

#[must_use]
pub fn analyze_internal_responsibilities(
    report: &PackageLocalReport,
    topology: &InternalPackageTopology,
    locality: &SymbolLocalityReport,
) -> InternalResponsibilityReport {
    analyze_internal_responsibilities_with_limits(
        report,
        topology,
        locality,
        DEFAULT_RESPONSIBILITIES_TOP_MODULES,
        DEFAULT_RESPONSIBILITIES_TOP_SYMBOLS,
    )
}

#[must_use]
pub fn analyze_internal_responsibilities_with_limits(
    report: &PackageLocalReport,
    topology: &InternalPackageTopology,
    locality: &SymbolLocalityReport,
    top_modules_limit: usize,
    top_symbols_limit: usize,
) -> InternalResponsibilityReport {
    let ctx = ResponsibilityContext::new(report, topology, locality);
    let grouping = run_grouping(&ctx);
    let indexes = RegionIndexes::build(&ctx);

    let regions = build_regions(&ctx, &grouping, &indexes, top_modules_limit);
    let relationships = build_relationships(&ctx, &grouping.region_of_module, top_symbols_limit);
    let region_cycles = build_region_cycles(&regions, &relationships);
    let path_seams = build_path_seams(&ctx, &grouping.region_of_module);
    let symbols = build_symbol_contexts(&ctx, &grouping.region_of_module);
    let modules = build_module_evidence(&ctx, &grouping, &indexes, &regions);

    let summary = build_summary(
        &ctx,
        &SummaryInputs {
            grouping: &grouping,
            regions: &regions,
            relationships: &relationships,
            region_cycles: &region_cycles,
            path_seams: &path_seams,
            symbols: &symbols,
            modules: &modules,
        },
    );

    let mut policy_joins = BTreeMap::new();
    policy_joins.insert(
        ResponsibilityJoinReason::ConceptFlow,
        "a direct edge between non-connector modules carries a localized concept seed".to_owned(),
    );
    policy_joins.insert(
        ResponsibilityJoinReason::DirectoryDependency,
        "a direct edge between non-connector modules in one directory below the root carries a localized symbol".to_owned(),
    );
    policy_joins.insert(
        ResponsibilityJoinReason::DirectoryFallback,
        "single modules no rule claimed, grouped by their shared directory below the root"
            .to_owned(),
    );

    InternalResponsibilityReport {
        limitations: vec![
            "behavior evidence profiles regions and is never a join reason".to_owned(),
            "anchors are package-level in the local report; no internal anchor constrains a join".to_owned(),
            "intra-module usage is not measured; a module's own symbols say nothing about its neighbors".to_owned(),
            "the root and technical roots carry no path evidence, so a flat package joins on concept flow alone".to_owned(),
        ],
        modules,
        package: topology.package.clone(),
        path_seams,
        policy: InternalResponsibilityReportPolicy {
            attachment: "a connector joins the one region its localized-symbol edges reach, else the one region any edge reaches; several regions leave it unresolved".to_owned(),
            bridge: "a bridge-role module with no join and localized-symbol edges into several regions is unresolved".to_owned(),
            connector_roles: CONNECTOR_ROLES.to_vec(),
            identity: "sha256 over the sorted member modules".to_owned(),
            joins: policy_joins,
            label: "the shared directory below the root; else the declared concept with the most region participants; else the highest fan-in module".to_owned(),
            localized_symbol: "a consumed symbol below the cutoff whose locality is neither package-distributed nor split".to_owned(),
            localized_symbol_cutoff: ctx.cutoff,
            order: "modules descending, then first module".to_owned(),
            technical_roots: topology.policy.technical_roots.clone(),
            unit: "nontrivial cycle, else one primary module".to_owned(),
        },
        region_cycles,
        regions,
        relationships,
        schema_version: INTERNAL_RESPONSIBILITY_SCHEMA_VERSION,
        summary,
        symbols,
        units: grouping.units,
        unresolved: grouping.unresolved,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::policy::{ExtractionPolicy, InternalLocalityPolicy, InternalTopologyPolicy};
    use crate::discovery::{FileKind, ModuleRole, ModuleRoleKind};
    use crate::internals::locality::analyze_symbol_locality;
    use crate::internals::topology::{
        ConceptSeedKind, PackageLocalIdentity, PackageLocalImport, PackageLocalImportKind,
        PackageLocalImportScope, PackageLocalSourceFile, PackageLocalSymbol, SymbolKind,
        analyze_internal_package_topology,
    };

    #[test]
    fn clusters_responsibilities_marks_aggregator_unresolved_and_computes_relationships() {
        let mut module_roles = BTreeMap::new();
        module_roles.insert(
            "pkg/src/index.ts".to_owned(),
            ModuleRole {
                entrypoint: true,
                kind: ModuleRoleKind::Aggregator,
                own_declarations: 0,
                re_exports: 2,
            },
        );

        let report = PackageLocalReport {
            package: PackageLocalIdentity {
                name: Some("@test/resp".into()),
                path: "pkg".into(),
            },
            sources: vec![
                PackageLocalSourceFile {
                    path: "pkg/src/index.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "pkg/src/auth/model.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "pkg/src/auth/login.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "pkg/src/billing/invoice.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "pkg/src/billing/charge.ts".into(),
                    kind: FileKind::Source,
                },
            ],
            symbols: vec![
                PackageLocalSymbol {
                    id: "sym:Session".into(),
                    name: "Session".into(),
                    kind: SymbolKind::Interface,
                    declaration_file: "pkg/src/auth/model.ts".into(),
                    exported: true,
                    package_public: true,
                    start_line: 1,
                },
                PackageLocalSymbol {
                    id: "sym:Invoice".into(),
                    name: "Invoice".into(),
                    kind: SymbolKind::Interface,
                    declaration_file: "pkg/src/billing/invoice.ts".into(),
                    exported: true,
                    package_public: true,
                    start_line: 1,
                },
                PackageLocalSymbol {
                    id: "sym:charge".into(),
                    name: "charge".into(),
                    kind: SymbolKind::Function,
                    declaration_file: "pkg/src/billing/charge.ts".into(),
                    exported: true,
                    package_public: false,
                    start_line: 1,
                },
            ],
            concept_seeds: vec![
                PackageLocalConceptSeed {
                    id: "sym:Session".into(),
                    name: "Session".into(),
                    kind: ConceptSeedKind::Interface,
                    file: "pkg/src/auth/model.ts".into(),
                },
                PackageLocalConceptSeed {
                    id: "sym:Invoice".into(),
                    name: "Invoice".into(),
                    kind: ConceptSeedKind::Interface,
                    file: "pkg/src/billing/invoice.ts".into(),
                },
            ],
            imports: vec![
                PackageLocalImport {
                    source_module: "pkg/src/auth/login.ts".into(),
                    target_module: Some("pkg/src/auth/model.ts".into()),
                    specifier: "./model".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Type,
                    imported_name: Some("Session".into()),
                    local_name: Some("Session".into()),
                    type_only: true,
                    binding_occurrences: Some(2),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "pkg/src/billing/charge.ts".into(),
                    target_module: Some("pkg/src/billing/invoice.ts".into()),
                    specifier: "./invoice".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Type,
                    imported_name: Some("Invoice".into()),
                    local_name: Some("Invoice".into()),
                    type_only: true,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "pkg/src/auth/login.ts".into(),
                    target_module: Some("pkg/src/billing/charge.ts".into()),
                    specifier: "../billing/charge".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Named,
                    imported_name: Some("charge".into()),
                    local_name: Some("charge".into()),
                    type_only: false,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "pkg/src/index.ts".into(),
                    target_module: Some("pkg/src/auth/model.ts".into()),
                    specifier: "./auth/model".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::ReExport,
                    imported_name: Some("Session".into()),
                    local_name: Some("Session".into()),
                    type_only: true,
                    binding_occurrences: Some(0),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "pkg/src/index.ts".into(),
                    target_module: Some("pkg/src/billing/invoice.ts".into()),
                    specifier: "./billing/invoice".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::ReExport,
                    imported_name: Some("Invoice".into()),
                    local_name: Some("Invoice".into()),
                    type_only: true,
                    binding_occurrences: Some(0),
                    members: None,
                    uses: None,
                },
            ],
            module_roles,
            ..Default::default()
        };

        let topo = analyze_internal_package_topology(&report, &InternalTopologyPolicy::default());
        let loc = analyze_symbol_locality(
            &report,
            &topo,
            &InternalLocalityPolicy::default(),
            &ExtractionPolicy::default().seed_kinds,
        );
        let resp = analyze_internal_responsibilities(&report, &topo, &loc);

        assert_eq!(resp.schema_version, INTERNAL_RESPONSIBILITY_SCHEMA_VERSION);
        assert_eq!(resp.regions.len(), 2);
        assert_eq!(resp.unresolved.len(), 1);
        assert_eq!(resp.unresolved[0].module, "src/index.ts");
        assert_eq!(
            resp.unresolved[0].reason,
            ResponsibilityAmbiguityReason::Aggregator
        );

        let auth_id = responsibility_id(&[
            "src/auth/login.ts".to_owned(),
            "src/auth/model.ts".to_owned(),
        ]);
        let billing_id = responsibility_id(&[
            "src/billing/charge.ts".to_owned(),
            "src/billing/invoice.ts".to_owned(),
        ]);
        let auth = resp
            .regions
            .iter()
            .find(|r| r.id == auth_id)
            .expect("auth region");
        let billing = resp
            .regions
            .iter()
            .find(|r| r.id == billing_id)
            .expect("billing region");
        assert_eq!(auth.label, "src/auth");
        assert_eq!(auth.label_basis, ResponsibilityLabelBasis::Directory);
        assert_eq!(billing.label, "src/billing");

        let rel = resp
            .relationships
            .iter()
            .find(|r| r.from == auth_id && r.to == billing_id)
            .expect("auth -> billing relationship");
        assert_eq!(rel.module_edges, 1);
        assert_eq!(rel.symbol_flow, 1);

        let login_ev = resp
            .modules
            .iter()
            .find(|m| m.module == "src/auth/login.ts")
            .expect("login ev");
        assert_eq!(login_ev.path_agrees_with_region, Some(true));
        assert_eq!(login_ev.status, ResponsibilityModuleStatus::Assigned);
    }
}
