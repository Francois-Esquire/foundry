mod dimensions;
mod dominance;
mod subjects;
mod summary;
mod types;

use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::internals::rewiring::facts::{InternalRewiringReport, ScenarioFamily};
use crate::ordering::js_locale_compare;

use dimensions::all_uncertainty_effects;
use dominance::{FamilyReviewState, build_ineligible_families, review_family};
use subjects::build_subjects;
use summary::summarize_review;
use types::{
    ARCHITECTURAL_PRESERVATIONS, DISPOSITION_PRECEDENCE, DOMINANCE_RULE, STANDING_LIMITATIONS,
};

pub use types::*;

fn build_defs<K: Copy + Ord>(all: &[K], def: impl Fn(K) -> &'static str) -> BTreeMap<K, String> {
    all.iter()
        .copied()
        .map(|k| (k, def(k).to_owned()))
        .collect()
}

#[must_use]
pub fn review_package_architecture(rewiring: &InternalRewiringReport) -> PackageArchitectureReview {
    review_package_architecture_with_policy(rewiring, &InternalReviewPolicy::default())
}

#[must_use]
pub fn review_package_architecture_with_policy(
    rewiring: &InternalRewiringReport,
    policy: &InternalReviewPolicy,
) -> PackageArchitectureReview {
    let mut state = FamilyReviewState::new(rewiring);
    let mut families: Vec<ScenarioFamilyReview> = Vec::new();
    let mut scenarios: Vec<ReviewedRewiringScenario> = Vec::new();

    let first_pass: Vec<&ScenarioFamily> = rewiring
        .families
        .iter()
        .filter(|f| !state.follows_another(f))
        .collect();
    let second_pass: Vec<&ScenarioFamily> = rewiring
        .families
        .iter()
        .filter(|f| state.follows_another(f))
        .collect();

    for family in first_pass.into_iter().chain(second_pass) {
        let (family_review, reviewed_members) = review_family(family, &mut state);
        scenarios.extend(reviewed_members);
        families.push(family_review);
    }

    let family_keys: FxHashSet<String> = families.iter().map(|f| f.id.clone()).collect();
    families.extend(build_ineligible_families(rewiring, &family_keys));

    families.sort_by(|a, b| js_locale_compare(&a.id, &b.id));
    let mut position: FxHashMap<&str, (usize, usize)> = FxHashMap::default();
    for (i, family) in families.iter().enumerate() {
        for (j, id) in family.scenarios.iter().enumerate() {
            position.insert(id.as_str(), (i, j));
        }
    }
    scenarios.sort_by_key(|s| {
        position
            .get(s.scenario_id.as_str())
            .copied()
            .unwrap_or((0, 0))
    });

    let subjects = build_subjects(&families, &scenarios, rewiring, policy);
    let summary = summarize_review(
        &families,
        &scenarios,
        &subjects,
        state.pair_counts,
        &state.tradeoff_pair_counts,
        &state.scenario_by_id,
    );

    let certainty_defs = build_defs(EffectCertainty::ALL, EffectCertainty::definition);
    let dimension_defs = build_defs(ReviewDimension::ALL, ReviewDimension::definition);
    let dimension_roles: BTreeMap<ReviewDimension, ReviewDimensionRole> = ReviewDimension::ALL
        .iter()
        .copied()
        .map(|d| (d, d.role()))
        .collect();
    let disposition_defs = build_defs(
        FamilyReviewDisposition::ALL,
        FamilyReviewDisposition::definition,
    );
    let status_defs = build_defs(ScenarioReviewStatus::ALL, ScenarioReviewStatus::definition);

    PackageArchitectureReview {
        families,
        limitations: vec![
            "effects are the V13.4 simulations; the review compares them and reads nothing else"
                .to_owned(),
            "a reduction is a direction, not an improvement: dimensions are compared separately and never weighted against each other"
                .to_owned(),
            "a package-public symbol's external consumers are outside the package boundary; every V13.4 movement keeps the symbol's public exposure, so the unevaluated external impact is recorded, not compared"
                .to_owned(),
            "no internal anchor model: an intentional boundary cannot be told from an incidental one; recorded on every movement, never compared"
                .to_owned(),
            "a promoted symbol's target scope has no responsibility, so its boundary effect is unresolved and blocks dominance both ways"
                .to_owned(),
            "a credible alternative is a comparison result, not a recommendation, a plan, or a readiness claim"
                .to_owned(),
        ],
        package: rewiring.package.clone(),
        policy: PackageArchitectureReviewPolicy {
            architectural_preservations: ARCHITECTURAL_PRESERVATIONS.to_vec(),
            certainty: certainty_defs,
            comparison_scope: "within scenario family".to_owned(),
            complex_subject: policy.complex_subject,
            dimension_definitions: dimension_defs,
            dimension_roles,
            dimensions: ReviewDimension::ALL.to_vec(),
            disposition_definitions: disposition_defs,
            disposition_precedence: DISPOSITION_PRECEDENCE.to_owned(),
            dispositions: FamilyReviewDisposition::ALL.to_vec(),
            dominance: DOMINANCE_RULE.to_owned(),
            ranking: "none".to_owned(),
            score: "none".to_owned(),
            severity: "none".to_owned(),
            standing_limitations: STANDING_LIMITATIONS.to_vec(),
            status_definitions: status_defs,
            statuses: ScenarioReviewStatus::ALL.to_vec(),
            uncertainty_effects: all_uncertainty_effects(),
        },
        scenarios,
        schema_version: PACKAGE_ARCHITECTURE_REVIEW_SCHEMA_VERSION,
        subjects,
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
    use crate::internals::composition::ImportUses;
    use crate::internals::locality::analyze_symbol_locality;
    use crate::internals::primitives::analyze_primitive_conventions;
    use crate::internals::responsibilities::analyze_internal_responsibilities;
    use crate::internals::rewiring::{
        CandidateSource, InternalRewiringScenarioKind, RewiringPreservation, ScenarioCandidate,
        ScenarioEligibility, ScenarioSubject, ScenarioSubjectKind, ScenarioUncertainty,
        ScenarioUncertaintyReason, analyze_internal_rewiring,
    };
    use crate::internals::topology::{
        ConceptRelationshipKind, ConceptSeedKind, PackageLocalAliasShape, PackageLocalCallee,
        PackageLocalComplexity, PackageLocalConceptParticipation, PackageLocalConceptSeed,
        PackageLocalDeclaration, PackageLocalDeclarationConcept, PackageLocalFunction,
        PackageLocalFunctionMetrics, PackageLocalIdentity, PackageLocalImport,
        PackageLocalImportKind, PackageLocalImportScope, PackageLocalInitializer,
        PackageLocalMembers, PackageLocalReport, PackageLocalSourceFile, PackageLocalSymbol,
        SymbolKind, analyze_internal_package_topology,
    };

    use super::*;

    fn build_stages_1_to_6_fixture() -> PackageLocalReport {
        let mut impl_rels = BTreeMap::new();
        impl_rels.insert(ConceptRelationshipKind::Implements, 1);

        PackageLocalReport {
            package: PackageLocalIdentity {
                name: Some("@test/review".into()),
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
    fn runs_full_stages_1_through_6_architecture_review() {
        let local = build_stages_1_to_6_fixture();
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
        let review = review_package_architecture(&rewiring);

        assert_eq!(
            review.schema_version,
            PACKAGE_ARCHITECTURE_REVIEW_SCHEMA_VERSION
        );
        assert_eq!(review.summary.composition_roots_preserved, 1);
        assert_eq!(review.summary.scenarios.total, rewiring.scenarios.len());
        assert!(!review.families.is_empty());
        assert!(!review.subjects.is_empty());

        let app_family = review
            .families
            .iter()
            .find(|f| f.id == "src/app.ts")
            .expect("src/app.ts family");
        assert_eq!(
            app_family.disposition,
            FamilyReviewDisposition::PreservationRequired
        );
        assert!(
            app_family
                .preservation_requirements
                .contains(&RewiringPreservation::CompositionRole)
        );
        assert!(review.families.iter().any(|f| f.disposition
            == FamilyReviewDisposition::PreservationRequired
            && f.id == "src/app.ts"));

        let shared_subject = review
            .subjects
            .iter()
            .find(|s| s.subject.key == "src/shared/types.ts")
            .expect("shared/types subject");
        assert!(shared_subject.families.len() >= 2);
        assert!(!shared_subject.nondominated_scenarios.is_empty());

        let colocate_reviews: Vec<&ReviewedRewiringScenario> = review
            .scenarios
            .iter()
            .filter(|s| s.kind == InternalRewiringScenarioKind::ColocatePrimitive)
            .collect();
        assert!(!colocate_reviews.is_empty());
        assert!(
            colocate_reviews
                .iter()
                .any(|r| r.measured_advantages.contains(&ReviewDimension::Locality))
        );

        assert!(review.scenarios.iter().any(|s| s.dominated_by.is_empty()));

        let json = serde_json::to_string(&review).expect("serialize review");
        let parsed: PackageArchitectureReview =
            serde_json::from_str(&json).expect("deserialize review");
        assert_eq!(parsed, review);
    }

    #[test]
    fn reviews_insufficient_evidence_family_and_redirect_after_non_credible_move() {
        let local = build_stages_1_to_6_fixture();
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
        let mut rewiring = analyze_internal_rewiring(&local, &topo, &loc, &resp, &prim);

        rewiring.candidates.push(ScenarioCandidate {
            eligibility: ScenarioEligibility {
                eligible: false,
                missing_evidence: vec!["a second consuming responsibility".to_owned()],
                reasons: vec!["one other responsibility consumes the group".to_owned()],
            },
            kind: InternalRewiringScenarioKind::PromotePrimitive,
            scenario_id: None,
            source: CandidateSource::CrossResponsibility,
            subject: ScenarioSubject {
                edges: None,
                key: "src/ineligible.ts".to_owned(),
                kind: ScenarioSubjectKind::Module,
                module: Some("src/ineligible.ts".to_owned()),
                relationship: None,
                symbol_ids: None,
            },
        });

        let redirect_parent_id = rewiring
            .scenarios
            .iter()
            .find(|s| s.kind == InternalRewiringScenarioKind::RedirectInternalDependency)
            .and_then(|s| {
                s.rationale
                    .facts
                    .iter()
                    .find_map(|f| f.strip_prefix("follows "))
            })
            .expect("redirect parent id")
            .to_owned();
        let parent_scenario = rewiring
            .scenarios
            .iter_mut()
            .find(|s| s.id == redirect_parent_id)
            .expect("parent scenario");
        parent_scenario.uncertainties.push(ScenarioUncertainty {
            detail: "blocked for test".to_owned(),
            reason: ScenarioUncertaintyReason::ClosureBlocked,
        });

        let review = review_package_architecture(&rewiring);

        let ineligible_family = review
            .families
            .iter()
            .find(|f| f.id == "src/ineligible.ts")
            .expect("ineligible family");
        assert_eq!(
            ineligible_family.disposition,
            FamilyReviewDisposition::InsufficientEvidence
        );
        assert_eq!(
            ineligible_family.missing_evidence,
            vec!["promote-primitive: a second consuming responsibility".to_owned()]
        );
        assert!(
            review
                .summary
                .families
                .by_disposition
                .get(&FamilyReviewDisposition::InsufficientEvidence)
                .copied()
                .unwrap_or(0)
                >= 1
        );

        let parent_review = review
            .scenarios
            .iter()
            .find(|s| s.scenario_id == redirect_parent_id)
            .expect("parent review");
        assert_eq!(parent_review.status, ScenarioReviewStatus::Uncertain);

        let redirect_review = review
            .scenarios
            .iter()
            .find(|s| {
                s.kind == InternalRewiringScenarioKind::RedirectInternalDependency
                    && rewiring
                        .scenarios
                        .iter()
                        .find(|raw| raw.id == s.scenario_id)
                        .is_some_and(|raw| {
                            raw.rationale
                                .facts
                                .iter()
                                .any(|f| f == &format!("follows {redirect_parent_id}"))
                        })
            })
            .expect("redirect review");
        assert_eq!(redirect_review.status, ScenarioReviewStatus::Uncertain);
        assert!(redirect_review.effects.iter().any(|dim| {
            dim.certainty == EffectCertainty::Conditional
                && dim
                    .conditions
                    .iter()
                    .any(|c| c.contains(&redirect_parent_id) && c.contains("which is uncertain"))
        }));
    }
}
