pub mod facts;
mod movement;
mod scenarios;
mod simulate;

use std::collections::BTreeMap;

use rustc_hash::FxHashMap;

use crate::internals::locality::SymbolLocalityReport;
use crate::internals::primitives::PrimitiveConventionReport;
use crate::internals::responsibilities::InternalResponsibilityReport;
use crate::internals::topology::{InternalPackageTopology, PackageLocalReport};
use crate::ordering::js_locale_compare;

pub use facts::{
    ALL_COMPOSITION_ROLES, AlignmentPolicy, BeforeAfter, CONTRACT_FAMILY, CandidateCounts,
    CandidateModuleRef, CandidateSource, ClosureBlocker, ClosureBlockerReason, ClosureDependency,
    ClosurePolicy, ClosureRelationship, ClosureSize, CompositionSummary, ContractPolicy,
    ConventionAlignment, ConventionEffects, CurrentArrangement, CurrentDependencyInfo,
    CurrentRelationshipInfo, CycleEffects, CycleOutcome, DependencyEffects, EXECUTABLE_ROLES,
    EdgeBoundaryClass, EffectsSummary, FamilySummaryCounts, HOSTABLE_ROLES,
    INTERNAL_REWIRING_SCHEMA_VERSION, IndirectionPolicy, InternalRewiringEffects,
    InternalRewiringPolicy, InternalRewiringReport, InternalRewiringReportPolicy,
    InternalRewiringScenario, InternalRewiringScenarioKind, InternalRewiringSummary,
    LocalityEffects, LocalityRelation, ModuleCompositionEffects, ModuleFanEffect,
    OrchestrationPolicy, ProposedArrangement, ProposedCollapse, ProposedRedirect, ProposedScope,
    ProposedSeparated, ProposedSurface, RELATIONSHIP_KINDS, ResponsibilityBoundaryEffects,
    RewiringCompositionEvidence, RewiringCompositionRootPolicy, RewiringFacts,
    RewiringPreservation, RoleGroup, STRUCTURAL_ROLES, ScenarioCandidate, ScenarioEdgeRef,
    ScenarioEligibility, ScenarioFamily, ScenarioProvenance, ScenarioRationale,
    ScenarioRelationshipRef, ScenarioSubject, ScenarioSubjectKind, ScenarioUncertainty,
    ScenarioUncertaintyReason, ScopeGroup, SplitPolicy, SurfacePolicy, SymbolMovementClosure,
    TargetEvidence, WIRING_ROLES, WideDependentCounts, composition_role_definition,
    format_js_number, format_role_counts, role_counts, role_groups, scenario_id, scope_group_key,
    scope_groups, subject_ids, summarize_rewiring,
};

use scenarios::{
    ScenarioCollection, collect_conventions, collect_modules, collect_relationships,
    collect_symbols,
};

#[must_use]
pub fn analyze_internal_rewiring(
    local: &PackageLocalReport,
    topology: &InternalPackageTopology,
    locality: &SymbolLocalityReport,
    responsibilities: &InternalResponsibilityReport,
    primitives: &PrimitiveConventionReport,
) -> InternalRewiringReport {
    analyze_internal_rewiring_with_policy(
        local,
        topology,
        locality,
        responsibilities,
        primitives,
        &InternalRewiringPolicy::default(),
    )
}

#[must_use]
pub fn analyze_internal_rewiring_with_policy(
    local: &PackageLocalReport,
    topology: &InternalPackageTopology,
    locality: &SymbolLocalityReport,
    responsibilities: &InternalResponsibilityReport,
    primitives: &PrimitiveConventionReport,
    policy: &InternalRewiringPolicy,
) -> InternalRewiringReport {
    let facts = RewiringFacts::build(
        local,
        topology,
        locality,
        responsibilities,
        primitives,
        policy.clone(),
    );
    let mut collection = ScenarioCollection::new();
    collect_symbols(&facts, &mut collection);
    collect_modules(&facts, &mut collection);
    collect_conventions(&facts, &mut collection);
    collect_relationships(&facts, &mut collection);

    collection.scenarios.sort_by(|a, b| {
        js_locale_compare(&a.subject.key, &b.subject.key)
            .then_with(|| a.kind.kind_index().cmp(&b.kind.kind_index()))
            .then_with(|| js_locale_compare(&a.id, &b.id))
    });
    collection.candidates.sort_by(|a, b| {
        js_locale_compare(&a.subject.key, &b.subject.key)
            .then_with(|| a.kind.kind_index().cmp(&b.kind.kind_index()))
    });

    let scenario_by_id: FxHashMap<&str, &InternalRewiringScenario> = collection
        .scenarios
        .iter()
        .map(|s| (s.id.as_str(), s))
        .collect();

    let mut families: Vec<ScenarioFamily> = collection
        .family_by_key
        .into_values()
        .map(|family| {
            let mut matched: Vec<&InternalRewiringScenario> = family
                .ids
                .iter()
                .filter_map(|id| scenario_by_id.get(id.as_str()).copied())
                .collect();
            matched.sort_by(|a, b| {
                a.kind
                    .kind_index()
                    .cmp(&b.kind.kind_index())
                    .then_with(|| js_locale_compare(&a.id, &b.id))
            });
            let preservation_only = matched.iter().all(|s| s.kind.is_preserving());
            let scenario_ids = matched.into_iter().map(|s| s.id.clone()).collect();
            ScenarioFamily {
                preservation_only,
                scenario_ids,
                subject: family.subject,
            }
        })
        .collect();
    families.sort_by(|a, b| js_locale_compare(&a.subject.key, &b.subject.key));

    let mut composition: Vec<RewiringCompositionEvidence> =
        facts.composition_by_module.values().cloned().collect();
    composition.sort_by(|a, b| js_locale_compare(&a.module, &b.module));

    let summary = summarize_rewiring(
        &collection.scenarios,
        &collection.candidates,
        &families,
        &composition,
        responsibilities,
    );

    let composition_role_definitions: BTreeMap<String, String> = ALL_COMPOSITION_ROLES
        .into_iter()
        .map(|r| {
            (
                r.as_str().to_owned(),
                composition_role_definition(r).to_owned(),
            )
        })
        .collect();
    let eligibility: BTreeMap<InternalRewiringScenarioKind, String> =
        InternalRewiringScenarioKind::ALL
            .iter()
            .copied()
            .map(|k| (k, k.eligibility_rule().to_owned()))
            .collect();
    let kind_definitions: BTreeMap<InternalRewiringScenarioKind, String> =
        InternalRewiringScenarioKind::ALL
            .iter()
            .copied()
            .map(|k| (k, k.definition().to_owned()))
            .collect();

    InternalRewiringReport {
        candidates: collection.candidates,
        composition,
        families,
        limitations: vec![
            "no internal anchor model: an intentional boundary cannot be told from an incidental one, so every movement scenario carries that uncertainty".to_owned(),
            "movement closure reads declaration-level relationships (annotations, typeof queries, callees, concept relationships); references inside function bodies are not measured".to_owned(),
            "a package-public symbol's external consumers are outside the package boundary; their impact is not evaluated".to_owned(),
            "composition evidence is syntactic: how internal import bindings are used, not what the calls do".to_owned(),
            "package anchors protect the package boundary, not internal placement, and are not used here".to_owned(),
            "effects are simulated over the affected subgraph from canonical topology; no source is read or written".to_owned(),
        ],
        package: responsibilities.package.clone(),
        policy: InternalRewiringReportPolicy {
            alignment: facts.policy.alignment,
            candidate_modules: facts.policy.candidate_modules,
            closure: facts.policy.closure,
            composition_role_definitions,
            composition_roles: ALL_COMPOSITION_ROLES.to_vec(),
            composition_root: facts.policy.composition_root,
            contract: facts.policy.contract,
            eligibility,
            identity: "sha256 over the kind, the sorted subject ids, and the proposed target"
                .to_owned(),
            indirection: facts.policy.indirection,
            kind_definitions,
            kinds: InternalRewiringScenarioKind::ALL.to_vec(),
            orchestration: facts.policy.orchestration,
            order: "subject key, then kind order with preserve-current first".to_owned(),
            ranking: "none".to_owned(),
            split: facts.policy.split,
            surface: facts.policy.surface,
            targets: "architectural scope and existing candidate modules; exact paths deferred"
                .to_owned(),
        },
        scenarios: collection.scenarios,
        schema_version: INTERNAL_REWIRING_SCHEMA_VERSION,
        summary,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use crate::config::policy::{
        ExtractionPolicy, InternalLocalityPolicy, InternalTopologyPolicy,
        PrimitiveConventionsPolicy,
    };
    use crate::discovery::FileKind;
    use crate::internals::composition::{CompositionRoleKind, ImportUses};
    use crate::internals::locality::analyze_symbol_locality;
    use crate::internals::primitives::{
        ConventionDimension, ConventionDimensionSummary, ConventionDimensionValue,
        ConventionExceptions, ConventionGroup, ConventionProvenance, ConventionScope,
        ConventionStatus, ConventionSupport, PlacementConvention, analyze_primitive_conventions,
    };
    use crate::internals::responsibilities::analyze_internal_responsibilities;
    use crate::internals::topology::{
        ConceptRelationshipKind, ConceptSeedKind, PackageLocalAliasShape, PackageLocalCallee,
        PackageLocalComplexity, PackageLocalConceptParticipation, PackageLocalConceptSeed,
        PackageLocalDeclaration, PackageLocalDeclarationConcept, PackageLocalFunction,
        PackageLocalFunctionMetrics, PackageLocalIdentity, PackageLocalImport,
        PackageLocalImportKind, PackageLocalImportScope, PackageLocalInitializer,
        PackageLocalMembers, PackageLocalReport, PackageLocalSourceFile, PackageLocalSymbol,
        SymbolKind, analyze_internal_package_topology,
    };
    use crate::lenses::file_roles::{FileRole, classify_file_role};

    use super::*;

    fn build_full_fixture() -> PackageLocalReport {
        let mut impl_rels = BTreeMap::new();
        impl_rels.insert(ConceptRelationshipKind::Implements, 1);

        PackageLocalReport {
            package: PackageLocalIdentity {
                name: Some("@test/rewire".into()),
                path: "pkg".into(),
            },
            sources: vec![
                PackageLocalSourceFile {
                    path: "pkg/src/auth/session.ts".into(),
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
                PackageLocalSourceFile {
                    path: "pkg/src/notify/send.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "pkg/src/shared/types.ts".into(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "pkg/src/app.ts".into(),
                    kind: FileKind::Source,
                },
            ],
            symbols: vec![
                PackageLocalSymbol {
                    id: "sym:AuthPort".into(),
                    name: "AuthPort".into(),
                    kind: SymbolKind::Interface,
                    declaration_file: "pkg/src/auth/session.ts".into(),
                    exported: true,
                    package_public: false,
                    start_line: 1,
                },
                PackageLocalSymbol {
                    id: "sym:AuthImpl".into(),
                    name: "AuthImpl".into(),
                    kind: SymbolKind::Class,
                    declaration_file: "pkg/src/auth/login.ts".into(),
                    exported: true,
                    package_public: false,
                    start_line: 1,
                },
                PackageLocalSymbol {
                    id: "sym:Invoice".into(),
                    name: "Invoice".into(),
                    kind: SymbolKind::Interface,
                    declaration_file: "pkg/src/billing/invoice.ts".into(),
                    exported: true,
                    package_public: false,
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
                PackageLocalSymbol {
                    id: "sym:sendMail".into(),
                    name: "sendMail".into(),
                    kind: SymbolKind::Function,
                    declaration_file: "pkg/src/notify/send.ts".into(),
                    exported: true,
                    package_public: false,
                    start_line: 1,
                },
                PackageLocalSymbol {
                    id: "sym:AuthId".into(),
                    name: "AuthId".into(),
                    kind: SymbolKind::Type,
                    declaration_file: "pkg/src/shared/types.ts".into(),
                    exported: true,
                    package_public: false,
                    start_line: 1,
                },
                PackageLocalSymbol {
                    id: "sym:BillSchema".into(),
                    name: "BillSchema".into(),
                    kind: SymbolKind::Variable,
                    declaration_file: "pkg/src/shared/types.ts".into(),
                    exported: true,
                    package_public: false,
                    start_line: 2,
                },
                PackageLocalSymbol {
                    id: "sym:BillDto".into(),
                    name: "BillDto".into(),
                    kind: SymbolKind::Type,
                    declaration_file: "pkg/src/shared/types.ts".into(),
                    exported: true,
                    package_public: false,
                    start_line: 3,
                },
                PackageLocalSymbol {
                    id: "sym:bootApp".into(),
                    name: "bootApp".into(),
                    kind: SymbolKind::Function,
                    declaration_file: "pkg/src/app.ts".into(),
                    exported: true,
                    package_public: true,
                    start_line: 1,
                },
            ],
            concept_seeds: vec![
                PackageLocalConceptSeed {
                    id: "sym:AuthPort".into(),
                    name: "AuthPort".into(),
                    kind: ConceptSeedKind::Interface,
                    file: "pkg/src/auth/session.ts".into(),
                },
                PackageLocalConceptSeed {
                    id: "sym:Invoice".into(),
                    name: "Invoice".into(),
                    kind: ConceptSeedKind::Interface,
                    file: "pkg/src/billing/invoice.ts".into(),
                },
            ],
            concept_participation: vec![
                PackageLocalConceptParticipation {
                    concept_id: "sym:AuthPort".into(),
                    module: "pkg/src/auth/login.ts".into(),
                    relationships: impl_rels.clone(),
                    symbols: vec!["sym:AuthImpl".into()],
                },
                PackageLocalConceptParticipation {
                    concept_id: "sym:Invoice".into(),
                    module: "pkg/src/billing/charge.ts".into(),
                    relationships: BTreeMap::from([(ConceptRelationshipKind::ParameterType, 1)]),
                    symbols: vec!["sym:charge".into()],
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
                    alias_shape: Some(PackageLocalAliasShape::Object),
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
                    source_module: "pkg/src/auth/login.ts".into(),
                    target_module: Some("pkg/src/auth/session.ts".into()),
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
                    target_module: Some("pkg/src/shared/types.ts".into()),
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
                    source_module: "pkg/src/auth/session.ts".into(),
                    target_module: Some("pkg/src/shared/types.ts".into()),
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
                    source_module: "pkg/src/billing/charge.ts".into(),
                    target_module: Some("pkg/src/shared/types.ts".into()),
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
                    source_module: "pkg/src/billing/charge.ts".into(),
                    target_module: Some("pkg/src/shared/types.ts".into()),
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
                PackageLocalImport {
                    source_module: "pkg/src/app.ts".into(),
                    target_module: Some("pkg/src/auth/login.ts".into()),
                    specifier: "./auth/login".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Named,
                    imported_name: Some("AuthImpl".into()),
                    local_name: Some("AuthImpl".into()),
                    type_only: false,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: Some(ImportUses {
                        constructed: 1,
                        ..ImportUses::default()
                    }),
                },
                PackageLocalImport {
                    source_module: "pkg/src/app.ts".into(),
                    target_module: Some("pkg/src/billing/charge.ts".into()),
                    specifier: "./billing/charge".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Named,
                    imported_name: Some("charge".into()),
                    local_name: Some("charge".into()),
                    type_only: false,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: Some(ImportUses {
                        called: 1,
                        ..ImportUses::default()
                    }),
                },
                PackageLocalImport {
                    source_module: "pkg/src/app.ts".into(),
                    target_module: Some("pkg/src/notify/send.ts".into()),
                    specifier: "./notify/send".into(),
                    scope: PackageLocalImportScope::Internal,
                    kind: PackageLocalImportKind::Named,
                    imported_name: Some("sendMail".into()),
                    local_name: Some("sendMail".into()),
                    type_only: false,
                    binding_occurrences: Some(1),
                    members: None,
                    uses: Some(ImportUses {
                        called: 1,
                        ..ImportUses::default()
                    }),
                },
            ],
            local_complexity: PackageLocalComplexity {
                functions: vec![PackageLocalFunction {
                    file: "pkg/src/billing/charge.ts".into(),
                    owner_symbol_id: Some("sym:charge".into()),
                    metrics: PackageLocalFunctionMetrics { statements: 6 },
                }],
            },
            ..Default::default()
        }
    }

    #[test]
    fn runs_stages_1_through_5_composition_split_and_colocate() {
        let local = build_full_fixture();
        let topo = analyze_internal_package_topology(&local, &InternalTopologyPolicy::default());
        let loc = analyze_symbol_locality(
            &local,
            &topo,
            &InternalLocalityPolicy::default(),
            &ExtractionPolicy::default().seed_kinds,
        );
        let resp = analyze_internal_responsibilities(&local, &topo, &loc);
        let prim = analyze_primitive_conventions(
            &local,
            &topo,
            &loc,
            &resp,
            &PrimitiveConventionsPolicy::default(),
        );
        let rewiring = analyze_internal_rewiring(&local, &topo, &loc, &resp, &prim);

        assert_eq!(rewiring.schema_version, INTERNAL_REWIRING_SCHEMA_VERSION);
        assert!(rewiring.summary.scenarios > 0);

        let app_comp = rewiring
            .composition
            .iter()
            .find(|entry| entry.module == "src/app.ts")
            .expect("src/app.ts");
        assert!(app_comp.composition_root);
        assert!(app_comp.roles.contains(&CompositionRoleKind::Orchestration));
        assert_eq!(rewiring.summary.composition.roots, 1);

        let app_prim = prim
            .modules
            .iter()
            .find(|m| m.module == "src/app.ts")
            .expect("app prim");
        assert_eq!(
            classify_file_role(&app_prim.to_file_role_evidence(app_comp.composition_root)),
            Some(FileRole::Junction)
        );

        let preserve_roots: Vec<_> = rewiring
            .scenarios
            .iter()
            .filter(|s| s.kind == InternalRewiringScenarioKind::PreserveCompositionRoot)
            .collect();
        assert_eq!(preserve_roots.len(), 1);
        assert_eq!(
            preserve_roots[0].subject.module.as_deref(),
            Some("src/app.ts")
        );

        let splits: Vec<_> = rewiring
            .scenarios
            .iter()
            .filter(|s| s.kind == InternalRewiringScenarioKind::SplitModuleByResponsibility)
            .collect();
        assert_eq!(splits.len(), 1);
        assert_eq!(
            splits[0].subject.module.as_deref(),
            Some("src/shared/types.ts")
        );

        let colocates: Vec<_> = rewiring
            .scenarios
            .iter()
            .filter(|s| s.kind == InternalRewiringScenarioKind::ColocatePrimitive)
            .collect();
        assert!(!colocates.is_empty());
        let redirects: Vec<_> = rewiring
            .scenarios
            .iter()
            .filter(|s| s.kind == InternalRewiringScenarioKind::RedirectInternalDependency)
            .collect();
        assert!(!redirects.is_empty());
        assert!(
            redirects[0]
                .rationale
                .facts
                .iter()
                .any(|f| f.starts_with("follows "))
        );

        assert!(rewiring.scenarios.iter().any(|s| {
            s.subject
                .symbol_ids
                .as_ref()
                .is_some_and(|ids| ids.iter().any(|id| id == "sym:BillSchema"))
        }));
        assert!(
            rewiring
                .scenarios
                .iter()
                .any(|s| { s.subject.module.as_deref() == Some("src/shared/types.ts") })
        );
    }

    #[test]
    fn deduplicates_convention_exception_ids_for_closure_size() {
        let mut local = build_full_fixture();
        for (id, name, line) in [("sym:ExtraA", "ExtraA", 4), ("sym:ExtraB", "ExtraB", 5)] {
            local.symbols.push(PackageLocalSymbol {
                id: id.into(),
                name: name.into(),
                kind: SymbolKind::Type,
                declaration_file: "pkg/src/shared/types.ts".into(),
                exported: true,
                package_public: false,
                start_line: line,
            });
            local.declarations.push(PackageLocalDeclaration {
                symbol_id: id.into(),
                ..Default::default()
            });
        }
        let topo = analyze_internal_package_topology(&local, &InternalTopologyPolicy::default());
        let loc = analyze_symbol_locality(
            &local,
            &topo,
            &InternalLocalityPolicy::default(),
            &ExtractionPolicy::default().seed_kinds,
        );
        let resp = analyze_internal_responsibilities(&local, &topo, &loc);
        let mut prim = analyze_primitive_conventions(
            &local,
            &topo,
            &loc,
            &resp,
            &PrimitiveConventionsPolicy::default(),
        );
        let bill_dto = prim
            .symbols
            .iter()
            .find(|s| s.symbol_id == "sym:BillDto")
            .expect("BillDto finding")
            .clone();
        let conv_scope = ConventionScope::from(bill_dto.scope);
        let conv_id = "conv:test-dedup".to_owned();
        prim.conventions.push(PlacementConvention {
            dimension: ConventionDimension::Module,
            exceptions: ConventionExceptions {
                symbols: 1,
                symbol_ids: vec!["sym:BillDto".to_owned(), "sym:BillDto".to_owned()],
            },
            id: conv_id.clone(),
            provenance: ConventionProvenance {
                basenames: Vec::new(),
            },
            role: bill_dto.primary_role,
            scope: conv_scope,
            support: ConventionSupport {
                symbols: 8,
                modules: 2,
                responsibilities: 2,
                symbol_ids: Vec::new(),
                module_ids: Vec::new(),
                responsibility_ids: Vec::new(),
            },
            value: "dedicated-role-module".to_owned(),
        });
        prim.convention_groups
            .retain(|g| !(g.role == bill_dto.primary_role && g.scope == conv_scope));
        prim.convention_groups.push(ConventionGroup {
            dimensions: BTreeMap::from([(
                ConventionDimension::Module,
                ConventionDimensionSummary {
                    status: ConventionStatus::Convention,
                    conventions: vec![conv_id],
                    values: vec![ConventionDimensionValue {
                        value: "dedicated-role-module".to_owned(),
                        symbols: 8,
                    }],
                },
            )]),
            role: bill_dto.primary_role,
            scope: conv_scope,
            symbols: 9,
        });

        let rewiring = analyze_internal_rewiring(&local, &topo, &loc, &resp, &prim);
        let align = rewiring
            .scenarios
            .iter()
            .find(|s| {
                s.kind == InternalRewiringScenarioKind::AlignWithConvention
                    && s.subject.module.as_deref() == Some("src/shared/types.ts")
            })
            .expect("align scenario");
        let closure = align.closure.as_ref().expect("align closure");
        assert_eq!(closure.subject, vec!["sym:BillDto".to_owned()]);
        assert_eq!(closure.size, ClosureSize::Small);
    }

    #[test]
    fn alignment_policy_supports_fractional_ratio_and_js_formatting() {
        let parsed: AlignmentPolicy =
            serde_json::from_str(r#"{"minimumSupportRatio":1.5}"#).expect("parse fractional");
        assert_eq!(parsed.minimum_support_ratio, 1.5);
        assert_eq!(
            serde_json::to_string(&AlignmentPolicy::default()).expect("serialize default"),
            r#"{"minimumSupportRatio":4}"#
        );
        assert_eq!(
            serde_json::to_string(&parsed).expect("serialize fractional"),
            r#"{"minimumSupportRatio":1.5}"#
        );
        assert_eq!(format_js_number(4.0), "4");
        assert_eq!(format_js_number(1.5), "1.5");

        let local = build_full_fixture();
        let topo = analyze_internal_package_topology(&local, &InternalTopologyPolicy::default());
        let loc = analyze_symbol_locality(
            &local,
            &topo,
            &InternalLocalityPolicy::default(),
            &ExtractionPolicy::default().seed_kinds,
        );
        let resp = analyze_internal_responsibilities(&local, &topo, &loc);
        let mut prim = analyze_primitive_conventions(
            &local,
            &topo,
            &loc,
            &resp,
            &PrimitiveConventionsPolicy::default(),
        );
        let auth_id = prim
            .symbols
            .iter()
            .find(|s| s.symbol_id == "sym:AuthId")
            .expect("AuthId finding")
            .clone();
        let conv_scope = ConventionScope::from(auth_id.scope);
        let conv_id = "conv:test-ratio".to_owned();
        prim.conventions.push(PlacementConvention {
            dimension: ConventionDimension::Module,
            exceptions: ConventionExceptions {
                symbols: 2,
                symbol_ids: vec!["sym:AuthId".to_owned()],
            },
            id: conv_id.clone(),
            provenance: ConventionProvenance {
                basenames: Vec::new(),
            },
            role: auth_id.primary_role,
            scope: conv_scope,
            support: ConventionSupport {
                symbols: 2,
                modules: 2,
                responsibilities: 2,
                symbol_ids: Vec::new(),
                module_ids: Vec::new(),
                responsibility_ids: Vec::new(),
            },
            value: "dedicated-role-module".to_owned(),
        });
        prim.convention_groups
            .retain(|g| !(g.role == auth_id.primary_role && g.scope == conv_scope));
        prim.convention_groups.push(ConventionGroup {
            dimensions: BTreeMap::from([(
                ConventionDimension::Module,
                ConventionDimensionSummary {
                    status: ConventionStatus::Convention,
                    conventions: vec![conv_id],
                    values: vec![ConventionDimensionValue {
                        value: "dedicated-role-module".to_owned(),
                        symbols: 2,
                    }],
                },
            )]),
            role: auth_id.primary_role,
            scope: conv_scope,
            symbols: 4,
        });

        let default_report = analyze_internal_rewiring(&local, &topo, &loc, &resp, &prim);
        let default_cand = default_report
            .candidates
            .iter()
            .find(|c| c.kind == InternalRewiringScenarioKind::AlignWithConvention)
            .expect("default align candidate");
        assert!(!default_cand.eligibility.eligible);
        assert_eq!(
            default_cand.eligibility.missing_evidence,
            vec!["support at least 4× exceptions".to_owned()]
        );

        let frac_policy = InternalRewiringPolicy {
            alignment: AlignmentPolicy {
                minimum_support_ratio: 1.5,
            },
            ..InternalRewiringPolicy::default()
        };
        let frac_report =
            analyze_internal_rewiring_with_policy(&local, &topo, &loc, &resp, &prim, &frac_policy);
        let frac_cand = frac_report
            .candidates
            .iter()
            .find(|c| c.kind == InternalRewiringScenarioKind::AlignWithConvention)
            .expect("fractional align candidate");
        assert!(!frac_cand.eligibility.eligible);
        assert_eq!(
            frac_cand.eligibility.missing_evidence,
            vec!["support at least 1.5× exceptions".to_owned()]
        );
    }

    #[test]
    fn moving_whole_scope_group_decrements_scope_groups_after() {
        let local = build_full_fixture();
        let topo = analyze_internal_package_topology(&local, &InternalTopologyPolicy::default());
        let loc = analyze_symbol_locality(
            &local,
            &topo,
            &InternalLocalityPolicy::default(),
            &ExtractionPolicy::default().seed_kinds,
        );
        let resp = analyze_internal_responsibilities(&local, &topo, &loc);
        let prim = analyze_primitive_conventions(
            &local,
            &topo,
            &loc,
            &resp,
            &PrimitiveConventionsPolicy::default(),
        );
        let rewiring = analyze_internal_rewiring(&local, &topo, &loc, &resp, &prim);

        let auth_move = rewiring
            .scenarios
            .iter()
            .find(|s| {
                s.kind == InternalRewiringScenarioKind::ColocatePrimitive
                    && s.subject.module.as_deref() == Some("src/shared/types.ts")
                    && s.subject
                        .symbol_ids
                        .as_ref()
                        .is_some_and(|ids| ids.iter().any(|id| id == "sym:AuthId"))
            })
            .expect("AuthId colocate scenario");
        assert_eq!(
            auth_move.effects.module_composition.scope_groups,
            BeforeAfter {
                before: 2,
                after: 1,
            }
        );
    }

    #[test]
    fn ambiguous_multi_candidate_local_move_does_not_add_module() {
        let baseline_local = build_full_fixture();
        let baseline_topo =
            analyze_internal_package_topology(&baseline_local, &InternalTopologyPolicy::default());
        let baseline_loc = analyze_symbol_locality(
            &baseline_local,
            &baseline_topo,
            &InternalLocalityPolicy::default(),
            &ExtractionPolicy::default().seed_kinds,
        );
        let baseline_resp =
            analyze_internal_responsibilities(&baseline_local, &baseline_topo, &baseline_loc);
        let baseline_prim = analyze_primitive_conventions(
            &baseline_local,
            &baseline_topo,
            &baseline_loc,
            &baseline_resp,
            &PrimitiveConventionsPolicy::default(),
        );
        let baseline_rewiring = analyze_internal_rewiring(
            &baseline_local,
            &baseline_topo,
            &baseline_loc,
            &baseline_resp,
            &baseline_prim,
        );
        let baseline_auth_move = baseline_rewiring
            .scenarios
            .iter()
            .find(|s| {
                s.kind == InternalRewiringScenarioKind::ColocatePrimitive
                    && s.subject.module.as_deref() == Some("src/shared/types.ts")
                    && s.subject
                        .symbol_ids
                        .as_ref()
                        .is_some_and(|ids| ids.iter().any(|id| id == "sym:AuthId"))
            })
            .expect("baseline AuthId colocate scenario");
        assert!(baseline_auth_move.proposed.candidate_modules.is_empty());
        assert_eq!(
            baseline_auth_move.effects.module_composition.modules,
            BeforeAfter {
                before: baseline_topo.summary.primary_modules,
                after: baseline_topo.summary.primary_modules + 1,
            }
        );

        let mut local = build_full_fixture();
        for (path, id, name, specifier) in [
            ("pkg/src/auth/id_a.ts", "sym:UserId", "UserId", "./id_a"),
            (
                "pkg/src/auth/id_b.ts",
                "sym:SessionId",
                "SessionId",
                "./id_b",
            ),
        ] {
            local.sources.push(PackageLocalSourceFile {
                path: path.into(),
                kind: FileKind::Source,
            });
            local.symbols.push(PackageLocalSymbol {
                id: id.into(),
                name: name.into(),
                kind: SymbolKind::Type,
                declaration_file: path.into(),
                exported: true,
                package_public: false,
                start_line: 1,
            });
            local.declarations.push(PackageLocalDeclaration {
                symbol_id: id.into(),
                alias_shape: Some(PackageLocalAliasShape::Brand),
                ..Default::default()
            });
            local.imports.push(PackageLocalImport {
                source_module: "pkg/src/auth/login.ts".into(),
                target_module: Some(path.into()),
                specifier: specifier.into(),
                scope: PackageLocalImportScope::Internal,
                kind: PackageLocalImportKind::Type,
                imported_name: Some(name.into()),
                local_name: Some(name.into()),
                type_only: true,
                binding_occurrences: Some(1),
                members: None,
                uses: None,
            });
        }

        let topo = analyze_internal_package_topology(&local, &InternalTopologyPolicy::default());
        let loc = analyze_symbol_locality(
            &local,
            &topo,
            &InternalLocalityPolicy::default(),
            &ExtractionPolicy::default().seed_kinds,
        );
        let resp = analyze_internal_responsibilities(&local, &topo, &loc);
        let prim = analyze_primitive_conventions(
            &local,
            &topo,
            &loc,
            &resp,
            &PrimitiveConventionsPolicy::default(),
        );
        let rewiring = analyze_internal_rewiring(&local, &topo, &loc, &resp, &prim);

        let auth_move = rewiring
            .scenarios
            .iter()
            .find(|s| {
                s.kind == InternalRewiringScenarioKind::ColocatePrimitive
                    && s.subject.module.as_deref() == Some("src/shared/types.ts")
                    && s.subject
                        .symbol_ids
                        .as_ref()
                        .is_some_and(|ids| ids.iter().any(|id| id == "sym:AuthId"))
            })
            .expect("ambiguous AuthId colocate scenario");
        assert_eq!(auth_move.proposed.candidate_modules.len(), 2);
        assert_eq!(
            auth_move.effects.module_composition.modules,
            BeforeAfter::same(topo.summary.primary_modules)
        );
    }
}
