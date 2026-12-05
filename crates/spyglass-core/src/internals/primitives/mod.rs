mod ambiguities;
mod composition;
mod conventions;
mod findings;
mod roles;
mod types;

use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::config::policy::PrimitiveConventionsPolicy;
use crate::internals::locality::{SymbolLocalityFinding, SymbolLocalityReport};
use crate::internals::responsibilities::{
    InternalResponsibilityReport, ResponsibilityAmbiguityReason, ResponsibilityModuleEvidence,
    ResponsibilityRegion, ResponsibilitySymbolContext,
};
use crate::internals::topology::{
    ConceptRelationshipKind, ConceptSeedKind, InternalDirectoryNode, InternalPackageTopology,
    PackageLocalDeclaration, PackageLocalReport, ROOT_DIRECTORY, SymbolKind,
    is_directory_above_regions, package_prefix, strip_package_prefix,
};
use crate::ordering::js_locale_compare;

use ambiguities::{collect_unresolved_ambiguities, summarize_primitives};
use composition::build_module_compositions;
use conventions::build_conventions;
use findings::build_symbol_findings;
use roles::{SymbolFacts, classify_all_symbols, depth_of};

pub use types::*;

struct PrimitivesContext<'a> {
    topology: &'a InternalPackageTopology,
    policy: &'a PrimitiveConventionsPolicy,
    module_evidence: FxHashMap<&'a str, &'a ResponsibilityModuleEvidence>,
    region_by_id: FxHashMap<&'a str, &'a ResponsibilityRegion>,
    ambiguity_by_module: FxHashMap<&'a str, ResponsibilityAmbiguityReason>,
    directory_node: FxHashMap<&'a str, &'a InternalDirectoryNode>,
    seed_kind: FxHashMap<&'a str, ConceptSeedKind>,
    facts: Vec<SymbolFacts<'a>>,
    facts_idx_by_id: FxHashMap<&'a str, usize>,
    implementers_of: FxHashMap<&'a str, Vec<String>>,
    derived_types_of: FxHashMap<&'a str, Vec<usize>>,
    region_root: FxHashMap<&'a str, String>,
    package_wide_threshold: usize,
}

impl<'a> PrimitivesContext<'a> {
    fn new(
        report: &'a PackageLocalReport,
        topology: &'a InternalPackageTopology,
        locality: &'a SymbolLocalityReport,
        responsibilities: &'a InternalResponsibilityReport,
        policy: &'a PrimitiveConventionsPolicy,
    ) -> Self {
        let prefix = package_prefix(&responsibilities.package.root);

        let declaration_by_id: FxHashMap<&'a str, &'a PackageLocalDeclaration> = report
            .declarations
            .iter()
            .map(|d| (d.symbol_id.as_str(), d))
            .collect();
        let finding_by_id: FxHashMap<&'a str, &'a SymbolLocalityFinding> = locality
            .symbols
            .iter()
            .map(|f| (f.symbol_id.as_str(), f))
            .collect();
        let context_by_id: FxHashMap<&'a str, &'a ResponsibilitySymbolContext> = responsibilities
            .symbols
            .iter()
            .map(|c| (c.symbol_id.as_str(), c))
            .collect();
        let module_evidence: FxHashMap<&'a str, &'a ResponsibilityModuleEvidence> =
            responsibilities
                .modules
                .iter()
                .map(|m| (m.module.as_str(), m))
                .collect();
        let region_by_id: FxHashMap<&'a str, &'a ResponsibilityRegion> = responsibilities
            .regions
            .iter()
            .map(|r| (r.id.as_str(), r))
            .collect();
        let ambiguity_by_module: FxHashMap<&'a str, ResponsibilityAmbiguityReason> =
            responsibilities
                .unresolved
                .iter()
                .map(|u| (u.module.as_str(), u.reason))
                .collect();
        let directory_node: FxHashMap<&'a str, &'a InternalDirectoryNode> = topology
            .directories
            .iter()
            .map(|d| (d.id.as_str(), d))
            .collect();

        let mut statements_by_owner: FxHashMap<&str, (usize, usize)> = FxHashMap::default();
        for func in &report.local_complexity.functions {
            if let Some(owner) = func.owner_symbol_id.as_deref() {
                let entry = statements_by_owner.entry(owner).or_insert((0, 0));
                entry.0 += func.metrics.statements;
                entry.1 += 1;
            }
        }

        let seed_kind: FxHashMap<&'a str, ConceptSeedKind> = report
            .concept_seeds
            .iter()
            .map(|s| (s.id.as_str(), s.kind))
            .collect();

        let mut facts: Vec<SymbolFacts<'a>> = report
            .symbols
            .iter()
            .filter_map(|symbol| {
                let declaration = *declaration_by_id.get(symbol.id.as_str())?;
                let module = strip_package_prefix(&symbol.declaration_file, &prefix).to_owned();
                if !module_evidence.contains_key(module.as_str()) {
                    return None;
                }
                let (statements, functions) = statements_by_owner
                    .get(symbol.id.as_str())
                    .copied()
                    .unwrap_or((0, 0));
                Some(SymbolFacts {
                    context: context_by_id.get(symbol.id.as_str()).copied(),
                    declaration,
                    finding: finding_by_id.get(symbol.id.as_str()).copied(),
                    functions,
                    module,
                    statements,
                    symbol,
                })
            })
            .collect();
        facts.sort_by(|a, b| js_locale_compare(&a.symbol.id, &b.symbol.id));

        let facts_idx_by_id: FxHashMap<&'a str, usize> = facts
            .iter()
            .enumerate()
            .map(|(idx, f)| (f.symbol.id.as_str(), idx))
            .collect();

        let mut implementers_of: FxHashMap<&'a str, Vec<String>> = FxHashMap::default();
        for entry in &facts {
            for concept in &entry.declaration.concepts {
                let implements = concept
                    .relationships
                    .get(&ConceptRelationshipKind::Implements)
                    .copied()
                    .unwrap_or(0);
                let extends = concept
                    .relationships
                    .get(&ConceptRelationshipKind::Extends)
                    .copied()
                    .unwrap_or(0);
                if implements > 0 || (extends > 0 && entry.symbol.kind == SymbolKind::Class) {
                    implementers_of
                        .entry(concept.concept_id.as_str())
                        .or_default()
                        .push(entry.symbol.id.clone());
                }
            }
        }

        let mut derived_types_of: FxHashMap<&'a str, Vec<usize>> = FxHashMap::default();
        for (idx, entry) in facts.iter().enumerate() {
            if entry.symbol.kind != SymbolKind::Type {
                continue;
            }
            if let Some(queries) = entry.declaration.type_queries.as_deref() {
                let mut seen: FxHashSet<&str> = FxHashSet::default();
                for q in queries {
                    if seen.insert(q.as_str()) {
                        derived_types_of.entry(q.as_str()).or_default().push(idx);
                    }
                }
            }
        }

        let placed_regions = responsibilities.regions.len();
        let package_wide_threshold = policy.package_wide_min_responsibilities.max(
            (policy.package_wide_responsibility_share * placed_regions as f64).ceil() as usize,
        );

        let mut ctx = Self {
            topology,
            policy,
            module_evidence,
            region_by_id,
            ambiguity_by_module,
            directory_node,
            seed_kind,
            facts,
            facts_idx_by_id,
            implementers_of,
            derived_types_of,
            region_root: FxHashMap::default(),
            package_wide_threshold,
        };

        let mut region_root: FxHashMap<&'a str, String> = FxHashMap::default();
        for region in &responsibilities.regions {
            let below: Vec<&str> = region
                .path
                .directories
                .iter()
                .map(String::as_str)
                .filter(|d| !ctx.above_regions(d))
                .collect();
            let mut candidates: Vec<&str> = if !below.is_empty() {
                below
            } else {
                region.path.directories.iter().map(String::as_str).collect()
            };
            candidates.sort_by(|a, b| {
                depth_of(a)
                    .cmp(&depth_of(b))
                    .then_with(|| js_locale_compare(a, b))
            });
            region_root.insert(
                region.id.as_str(),
                candidates
                    .first()
                    .copied()
                    .unwrap_or(ROOT_DIRECTORY)
                    .to_owned(),
            );
        }
        ctx.region_root = region_root;
        ctx
    }

    pub(super) fn above_regions(&self, directory: &str) -> bool {
        is_directory_above_regions(
            self.directory_node.get(directory).copied(),
            directory,
            &self.topology.policy.technical_roots,
            false,
        )
    }
}

#[must_use]
pub fn analyze_primitive_conventions(
    report: &PackageLocalReport,
    topology: &InternalPackageTopology,
    locality: &SymbolLocalityReport,
    responsibilities: &InternalResponsibilityReport,
    policy: &PrimitiveConventionsPolicy,
) -> PrimitiveConventionReport {
    analyze_primitive_conventions_with_limit(
        report,
        topology,
        locality,
        responsibilities,
        policy,
        DEFAULT_PRIMITIVES_TOP_CONVENTIONS,
    )
}

#[must_use]
pub fn analyze_primitive_conventions_with_limit(
    report: &PackageLocalReport,
    topology: &InternalPackageTopology,
    locality: &SymbolLocalityReport,
    responsibilities: &InternalResponsibilityReport,
    policy: &PrimitiveConventionsPolicy,
    top_conventions_limit: usize,
) -> PrimitiveConventionReport {
    let ctx = PrimitivesContext::new(report, topology, locality, responsibilities, policy);
    let (classified, schema_symbols) = classify_all_symbols(&ctx);
    let (compositions, dedicated_directory) =
        build_module_compositions(&ctx, &classified, &schema_symbols);
    let symbols = build_symbol_findings(&ctx, &classified, &compositions, &dedicated_directory);
    let (conventions, convention_groups) =
        build_conventions(&symbols, policy, top_conventions_limit);
    let unresolved = collect_unresolved_ambiguities(&ctx.facts, &classified);

    let mut modules: Vec<PrimitiveModuleFinding> =
        compositions.into_values().map(|c| c.finding).collect();
    modules.sort_by(|a, b| js_locale_compare(&a.module, &b.module));

    let summary = summarize_primitives(
        &symbols,
        &modules,
        &convention_groups,
        &unresolved,
        responsibilities,
    );

    let role_definitions: BTreeMap<ArchitecturalRole, String> = ArchitecturalRole::ALL
        .iter()
        .copied()
        .map(|r| (r, r.definition().to_owned()))
        .collect();
    let scope_definitions: BTreeMap<ArchitecturalScopeClass, String> = ArchitecturalScopeClass::ALL
        .iter()
        .copied()
        .map(|s| (s, s.definition().to_owned()))
        .collect();

    PrimitiveConventionReport {
        convention_groups,
        conventions,
        limitations: vec![
            "use of a symbol inside its own module is not measured, so module-local says only that nothing else can reach it".to_owned(),
            "external consumers are outside the package boundary; a package-public symbol with no internal consumer is unclear, not package-wide".to_owned(),
            "adapter evidence is limited to a held contract property type; conversion behavior is not recognized".to_owned(),
            "representation reuses the V7 relationship kinds (extension, alias, typeof a schema); row, record, and DTO shapes without such a relationship stay type".to_owned(),
            "configuration is told from constant by the annotated type's name or the value's name; there is no structural signature for settings".to_owned(),
        ],
        modules,
        package: responsibilities.package.clone(),
        policy: PrimitiveConventionReportPolicy {
            conventions: ConventionsSupportPolicy {
                minimum_support: policy.convention_min_support,
            },
            dedicated_role_share: policy.dedicated_role_share,
            hub: HubPolicy {
                minimum_symbols: policy.hub_min_symbols,
                minimum_responsibilities: policy.hub_min_responsibilities,
            },
            module_shape_universe: "exported symbols; private declarations count in totals only"
                .to_owned(),
            naming: "supporting evidence only; a disagreement with structural evidence is recorded, never applied".to_owned(),
            package_wide: PackageWidePolicy {
                minimum_responsibilities: policy.package_wide_min_responsibilities,
                responsibility_share: policy.package_wide_responsibility_share,
                threshold: ctx.package_wide_threshold,
            },
            role_basenames: policy.role_basenames.clone(),
            role_definitions,
            role_precedence: ArchitecturalRole::PRECEDENCE.to_vec(),
            roles: ArchitecturalRole::ALL.to_vec(),
            schema_libraries: policy.schema_libraries.clone(),
            scope_definitions,
            scopes: ArchitecturalScopeClass::ALL.to_vec(),
            symbol_universe: "top-level declarations of primary modules".to_owned(),
            technical_roots: topology.policy.technical_roots.clone(),
            utility: UtilityPolicy {
                maximum_statements: policy.utility_max_statements,
                minimum_consumers: policy.utility_min_consumers,
            },
        },
        schema_version: PRIMITIVE_CONVENTION_SCHEMA_VERSION,
        summary,
        symbols,
        unresolved,
    }
}

#[cfg(test)]
mod tests {
    use super::roles::{
        is_configuration_name, is_factory_name, is_identifier_name, is_screaming_snake_case,
    };
    use super::*;
    use crate::config::policy::{ExtractionPolicy, InternalLocalityPolicy, InternalTopologyPolicy};
    use crate::discovery::FileKind;
    use crate::internals::locality::analyze_symbol_locality;
    use crate::internals::responsibilities::analyze_internal_responsibilities;
    use crate::internals::topology::{
        PackageLocalAliasShape, PackageLocalCallee, PackageLocalComplexity,
        PackageLocalConceptSeed, PackageLocalDeclarationConcept, PackageLocalFunction,
        PackageLocalFunctionMetrics, PackageLocalIdentity, PackageLocalImport,
        PackageLocalImportKind, PackageLocalImportScope, PackageLocalInitializer,
        PackageLocalMembers, PackageLocalSourceFile, PackageLocalSymbol,
        analyze_internal_package_topology,
    };
    use crate::lenses::file_roles::{FileRole, classify_file_role};

    #[test]
    fn matches_naming_helpers_without_regex() {
        assert!(is_screaming_snake_case("MAX_RETRIES"));
        assert!(is_screaming_snake_case("HTTP_2_TIMEOUT"));
        assert!(!is_screaming_snake_case("SINGLE"));
        assert!(!is_screaming_snake_case("_LEADING"));
        assert!(!is_screaming_snake_case("A__B"));
        assert!(is_factory_name("createClient"));
        assert!(is_factory_name("buildStore"));
        assert!(!is_factory_name("creator"));
        assert!(is_identifier_name("UserId"));
        assert!(is_configuration_name("DEFAULT_LIMITS"));
        assert!(is_configuration_name("AnalysisPolicy"));
    }

    #[test]
    fn classifies_primitive_roles_module_fragmentation_and_feeds_file_roles() {
        let mut impl_rels = BTreeMap::new();
        impl_rels.insert(ConceptRelationshipKind::Implements, 1);

        let report = PackageLocalReport {
            package: PackageLocalIdentity {
                name: Some("@test/prim".into()),
                path: "prim".into(),
            },
            sources: vec![
                PackageLocalSourceFile {
                    path: "prim/src/shared/types.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "prim/src/auth/login.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "prim/src/auth/session.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "prim/src/billing/invoice.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "prim/src/billing/charge.ts".into(),
                    kind: FileKind::Source,
                },
            ],
            symbols: vec![
                PackageLocalSymbol {
                    id: "sym:AuthId".into(),
                    name: "AuthId".into(),
                    kind: SymbolKind::Type,
                    declaration_file: "prim/src/shared/types.ts".into(),
                    exported: true,
                    package_public: true,
                    start_line: 1,
                },
                PackageLocalSymbol {
                    id: "sym:BillSchema".into(),
                    name: "BillSchema".into(),
                    kind: SymbolKind::Variable,
                    declaration_file: "prim/src/shared/types.ts".into(),
                    exported: true,
                    package_public: false,
                    start_line: 2,
                },
                PackageLocalSymbol {
                    id: "sym:BillDto".into(),
                    name: "BillDto".into(),
                    kind: SymbolKind::Type,
                    declaration_file: "prim/src/shared/types.ts".into(),
                    exported: true,
                    package_public: false,
                    start_line: 3,
                },
                PackageLocalSymbol {
                    id: "sym:AuthPort".into(),
                    name: "AuthPort".into(),
                    kind: SymbolKind::Interface,
                    declaration_file: "prim/src/auth/session.ts".into(),
                    exported: true,
                    package_public: true,
                    start_line: 1,
                },
                PackageLocalSymbol {
                    id: "sym:AuthImpl".into(),
                    name: "AuthImpl".into(),
                    kind: SymbolKind::Class,
                    declaration_file: "prim/src/auth/login.ts".into(),
                    exported: true,
                    package_public: false,
                    start_line: 1,
                },
                PackageLocalSymbol {
                    id: "sym:Invoice".into(),
                    name: "Invoice".into(),
                    kind: SymbolKind::Interface,
                    declaration_file: "prim/src/billing/invoice.ts".into(),
                    exported: true,
                    package_public: true,
                    start_line: 1,
                },
                PackageLocalSymbol {
                    id: "sym:charge".into(),
                    name: "charge".into(),
                    kind: SymbolKind::Function,
                    declaration_file: "prim/src/billing/charge.ts".into(),
                    exported: true,
                    package_public: false,
                    start_line: 1,
                },
            ],
            concept_seeds: vec![
                PackageLocalConceptSeed {
                    id: "sym:AuthPort".into(),
                    name: "AuthPort".into(),
                    kind: ConceptSeedKind::Interface,
                    file: "prim/src/auth/session.ts".into(),
                },
                PackageLocalConceptSeed {
                    id: "sym:Invoice".into(),
                    name: "Invoice".into(),
                    kind: ConceptSeedKind::Interface,
                    file: "prim/src/billing/invoice.ts".into(),
                },
            ],
            declarations: vec![
                PackageLocalDeclaration {
                    symbol_id: "sym:AuthId".into(),
                    alias_shape: Some(PackageLocalAliasShape::Brand),
                    ..Default::default()
                },
                PackageLocalDeclaration {
                    symbol_id: "sym:BillSchema".into(),
                    initializer: Some(PackageLocalInitializer::Call),
                    callee: Some(PackageLocalCallee {
                        name: "z.object".into(),
                        specifier: Some("zod".into()),
                        symbol_id: None,
                    }),
                    ..Default::default()
                },
                PackageLocalDeclaration {
                    symbol_id: "sym:BillDto".into(),
                    alias_shape: Some(PackageLocalAliasShape::Other),
                    type_queries: Some(vec!["sym:BillSchema".into()]),
                    ..Default::default()
                },
                PackageLocalDeclaration {
                    symbol_id: "sym:AuthPort".into(),
                    members: Some(PackageLocalMembers {
                        methods: 1,
                        properties: 0,
                    }),
                    ..Default::default()
                },
                PackageLocalDeclaration {
                    symbol_id: "sym:AuthImpl".into(),
                    concepts: vec![PackageLocalDeclarationConcept {
                        concept_id: "sym:AuthPort".into(),
                        relationships: impl_rels,
                    }],
                    members: Some(PackageLocalMembers {
                        methods: 1,
                        properties: 0,
                    }),
                    ..Default::default()
                },
                PackageLocalDeclaration {
                    symbol_id: "sym:Invoice".into(),
                    members: Some(PackageLocalMembers {
                        methods: 0,
                        properties: 2,
                    }),
                    ..Default::default()
                },
                PackageLocalDeclaration {
                    symbol_id: "sym:charge".into(),
                    concepts: vec![PackageLocalDeclarationConcept {
                        concept_id: "sym:Invoice".into(),
                        relationships: BTreeMap::from([(
                            ConceptRelationshipKind::ParameterType,
                            1,
                        )]),
                    }],
                    ..Default::default()
                },
            ],
            imports: vec![
                PackageLocalImport {
                    source_module: "prim/src/auth/login.ts".into(),
                    target_module: Some("prim/src/auth/session.ts".into()),
                    specifier: "./session".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Type,
                    imported_name: Some("AuthPort".into()),
                    local_name: Some("AuthPort".into()),
                    type_only: true,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "prim/src/billing/charge.ts".into(),
                    target_module: Some("prim/src/billing/invoice.ts".into()),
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
                    source_module: "prim/src/auth/login.ts".into(),
                    target_module: Some("prim/src/shared/types.ts".into()),
                    specifier: "../shared/types".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Type,
                    imported_name: Some("AuthId".into()),
                    local_name: Some("AuthId".into()),
                    type_only: true,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "prim/src/auth/session.ts".into(),
                    target_module: Some("prim/src/shared/types.ts".into()),
                    specifier: "../shared/types".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Type,
                    imported_name: Some("AuthId".into()),
                    local_name: Some("AuthId".into()),
                    type_only: true,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "prim/src/billing/charge.ts".into(),
                    target_module: Some("prim/src/shared/types.ts".into()),
                    specifier: "../shared/types".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Named,
                    imported_name: Some("BillSchema".into()),
                    local_name: Some("BillSchema".into()),
                    type_only: false,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
                PackageLocalImport {
                    source_module: "prim/src/billing/charge.ts".into(),
                    target_module: Some("prim/src/shared/types.ts".into()),
                    specifier: "../shared/types".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Type,
                    imported_name: Some("BillDto".into()),
                    local_name: Some("BillDto".into()),
                    type_only: true,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: None,
                },
            ],
            local_complexity: PackageLocalComplexity {
                functions: vec![PackageLocalFunction {
                    file: "prim/src/billing/charge.ts".into(),
                    owner_symbol_id: Some("sym:charge".into()),
                    metrics: PackageLocalFunctionMetrics { statements: 6 },
                }],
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
        let resp = analyze_internal_responsibilities(&report, &topo, &loc);
        let prim = analyze_primitive_conventions(
            &report,
            &topo,
            &loc,
            &resp,
            &PrimitiveConventionsPolicy::default(),
        );

        assert_eq!(prim.schema_version, PRIMITIVE_CONVENTION_SCHEMA_VERSION);
        let role_of = |id: &str| {
            prim.symbols
                .iter()
                .find(|s| s.symbol_id == id)
                .map(|s| s.primary_role)
        };
        assert_eq!(role_of("sym:AuthId"), Some(ArchitecturalRole::Identifier));
        assert_eq!(role_of("sym:BillSchema"), Some(ArchitecturalRole::Schema));
        assert_eq!(
            role_of("sym:BillDto"),
            Some(ArchitecturalRole::Representation)
        );
        assert_eq!(role_of("sym:AuthPort"), Some(ArchitecturalRole::Contract));
        assert_eq!(
            role_of("sym:AuthImpl"),
            Some(ArchitecturalRole::Implementation)
        );

        let shared_mod = prim
            .modules
            .iter()
            .find(|m| m.module == "src/shared/types.ts")
            .expect("shared/types.ts");
        assert_eq!(
            shared_mod.composition.scopes,
            ModuleScopeComposition::MixedScope
        );
        assert_eq!(shared_mod.fragmentation.local_groups, 2);
        assert!(shared_mod.role_basename);
        assert!(
            shared_mod
                .colocations
                .contains(&ColocationPattern::SchemaType)
        );
        assert_eq!(prim.summary.misleading_role_basenames, 1);

        assert_eq!(
            classify_file_role(&shared_mod.to_file_role_evidence(false)),
            Some(FileRole::Mixed)
        );
    }

    #[test]
    fn propagates_reverse_chain_schemas_and_terminates_on_schema_cycles() {
        let chain_len = 200usize;
        let mut symbols = Vec::with_capacity(chain_len + 3);
        let mut declarations = Vec::with_capacity(chain_len + 3);

        for idx in 0..chain_len {
            let id = format!("sym:Schema{idx:03}");
            let name = format!("Schema{idx:03}");
            symbols.push(PackageLocalSymbol {
                id: id.clone(),
                name,
                kind: SymbolKind::Variable,
                declaration_file: "prim/src/schemas.ts".into(),
                exported: true,
                package_public: false,
                start_line: idx + 1,
            });
            let callee = if idx + 1 == chain_len {
                PackageLocalCallee {
                    name: "z.object".into(),
                    specifier: Some("zod".into()),
                    symbol_id: None,
                }
            } else {
                PackageLocalCallee {
                    name: format!("Schema{:03}.extend", idx + 1),
                    specifier: None,
                    symbol_id: Some(format!("sym:Schema{:03}", idx + 1)),
                }
            };
            declarations.push(PackageLocalDeclaration {
                symbol_id: id,
                initializer: Some(PackageLocalInitializer::Call),
                callee: Some(callee),
                ..Default::default()
            });
        }

        symbols.push(PackageLocalSymbol {
            id: "sym:CycleA".into(),
            name: "CycleA".into(),
            kind: SymbolKind::Variable,
            declaration_file: "prim/src/schemas.ts".into(),
            exported: true,
            package_public: false,
            start_line: chain_len + 1,
        });
        declarations.push(PackageLocalDeclaration {
            symbol_id: "sym:CycleA".into(),
            initializer: Some(PackageLocalInitializer::Call),
            callee: Some(PackageLocalCallee {
                name: "CycleB.extend".into(),
                specifier: None,
                symbol_id: Some("sym:CycleB".into()),
            }),
            ..Default::default()
        });

        symbols.push(PackageLocalSymbol {
            id: "sym:CycleB".into(),
            name: "CycleB".into(),
            kind: SymbolKind::Variable,
            declaration_file: "prim/src/schemas.ts".into(),
            exported: true,
            package_public: false,
            start_line: chain_len + 2,
        });
        declarations.push(PackageLocalDeclaration {
            symbol_id: "sym:CycleB".into(),
            initializer: Some(PackageLocalInitializer::Call),
            callee: Some(PackageLocalCallee {
                name: "CycleA.extend".into(),
                specifier: None,
                symbol_id: Some("sym:CycleA".into()),
            }),
            ..Default::default()
        });

        symbols.push(PackageLocalSymbol {
            id: "sym:DerivedFrom000".into(),
            name: "DerivedFrom000".into(),
            kind: SymbolKind::Type,
            declaration_file: "prim/src/schemas.ts".into(),
            exported: true,
            package_public: false,
            start_line: chain_len + 3,
        });
        declarations.push(PackageLocalDeclaration {
            symbol_id: "sym:DerivedFrom000".into(),
            alias_shape: Some(PackageLocalAliasShape::Other),
            type_queries: Some(vec!["sym:Schema000".into()]),
            ..Default::default()
        });

        let report = PackageLocalReport {
            package: PackageLocalIdentity {
                name: Some("@test/schema-chain".into()),
                path: "prim".into(),
            },
            sources: vec![PackageLocalSourceFile {
                path: "prim/src/schemas.ts".into(),
                kind: FileKind::Source,
            }],
            symbols,
            declarations,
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
        let prim = analyze_primitive_conventions(
            &report,
            &topo,
            &loc,
            &resp,
            &PrimitiveConventionsPolicy::default(),
        );

        let role_of = |id: &str| {
            prim.symbols
                .iter()
                .find(|s| s.symbol_id == id)
                .map(|s| s.primary_role)
        };
        for idx in 0..chain_len {
            let id = format!("sym:Schema{idx:03}");
            assert_eq!(role_of(&id), Some(ArchitecturalRole::Schema));
        }
        assert_eq!(role_of("sym:CycleA"), Some(ArchitecturalRole::Value));
        assert_eq!(role_of("sym:CycleB"), Some(ArchitecturalRole::Value));
        assert_eq!(
            role_of("sym:DerivedFrom000"),
            Some(ArchitecturalRole::Representation)
        );
        let schema_000 = prim
            .symbols
            .iter()
            .find(|s| s.symbol_id == "sym:Schema000")
            .expect("Schema000");
        assert_eq!(
            schema_000.relations.derived_types,
            Some(ColocationSplit {
                colocated: 1,
                elsewhere: 0,
            })
        );
    }
}
