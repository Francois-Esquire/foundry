use crate::concepts::distribution::ConceptDistributionShape;
use crate::concepts::inventory::ConceptSeedKind;
use crate::concepts::locality::{
    BehavioralLocalityShape, ConceptBoundaryEdge, ConceptDistributionSlot,
    ConceptLocalityDistribution, ConceptReferenceHalo,
};
use crate::concepts::overlap::ConceptIdentity;
use crate::concepts::ownership::{
    ConceptOwnershipTension, ConceptOwnershipTensionKind, OwnershipAlignment,
};

use super::*;

pub(crate) fn base_facts(seed_pkg: &str, foreign_pkg: &str) -> RecenteringFacts {
    RecenteringFacts {
        alignment: OwnershipAlignment::Divergent,
        behavior: RecenteringBehaviorProfile {
            by_kind: BehaviorEvidenceKindCounts {
                construction: 0,
                conversion: 0,
                implementation: 0,
                parameter_consumer: 1,
                return_count: 4,
            },
            by_package: vec![
                RecenteringBehaviorPackageRow {
                    by_kind: BehaviorEvidenceKindCounts {
                        construction: 0,
                        conversion: 0,
                        implementation: 0,
                        parameter_consumer: 0,
                        return_count: 4,
                    },
                    package: foreign_pkg.to_string(),
                    strong: 4,
                    weak: 0,
                },
                RecenteringBehaviorPackageRow {
                    by_kind: BehaviorEvidenceKindCounts {
                        construction: 0,
                        conversion: 0,
                        implementation: 0,
                        parameter_consumer: 1,
                        return_count: 0,
                    },
                    package: seed_pkg.to_string(),
                    strong: 0,
                    weak: 1,
                },
            ],
            primary_strong_package: Some(foreign_pkg.to_string()),
            primary_strong_share: Some(1.0),
            source: 5,
            strong: 4,
            strong_modules: 3,
            top_two_strong_module_share: Some(0.6),
            weak: 1,
        },
        behavior_edges: vec![ConceptBoundaryEdge {
            from: foreign_pkg.to_string(),
            to: seed_pkg.to_string(),
        }],
        behavior_modules: vec![
            RecenteringBehaviorModule {
                conversion: 0,
                implementation: 0,
                module: "packages/foreign/src/a.ts".to_string(),
                package: foreign_pkg.to_string(),
                return_count: 2,
                weak: 0,
            },
            RecenteringBehaviorModule {
                conversion: 0,
                implementation: 0,
                module: "packages/foreign/src/b.ts".to_string(),
                package: foreign_pkg.to_string(),
                return_count: 1,
                weak: 0,
            },
            RecenteringBehaviorModule {
                conversion: 0,
                implementation: 0,
                module: "packages/foreign/src/c.ts".to_string(),
                package: foreign_pkg.to_string(),
                return_count: 1,
                weak: 0,
            },
        ],
        boundaries: vec![RecenteringBoundaryUse {
            concept_imported_modules: vec!["packages/core/src/widget.ts".to_string()],
            concept_imported_sites_by_module: vec![ModuleImportSites {
                module: "packages/core/src/widget.ts".to_string(),
                import_sites: 25,
            }],
            concept_importing_modules: vec!["packages/foreign/src/a.ts".to_string()],
            concept_import_sites_by_module: vec![ModuleImportSites {
                module: "packages/foreign/src/a.ts".to_string(),
                import_sites: 25,
            }],
            destination_modules: 1,
            foreign_package: foreign_pkg.to_string(),
            from: foreign_pkg.to_string(),
            import_sites: 25,
            source_modules: 3,
            to: seed_pkg.to_string(),
        }],
        concept: ConceptIdentity {
            file: "packages/core/src/widget.ts".to_string(),
            id: "packages/core/src/widget.ts#Widget".to_string(),
            in_target: true,
            kind: ConceptSeedKind::Interface,
            name: "Widget".to_string(),
            package: seed_pkg.to_string(),
        },
        consumer_boundaries: Vec::new(),
        contract_without_implementations: false,
        disconnected_pairs: Vec::new(),
        distribution: ConceptLocalityDistribution {
            representation: ConceptDistributionSlot {
                package: Some(foreign_pkg.to_string()),
                share: Some(0.8),
            },
            usage: ConceptDistributionSlot {
                package: Some(foreign_pkg.to_string()),
                share: Some(0.8),
            },
        },
        distribution_shapes: vec![ConceptDistributionShape::CrossPackage],
        halo: ConceptReferenceHalo {
            modules: 4,
            packages: 2,
            references: 12,
        },
        history: None,
        hotspot_modules: Vec::new(),
        intent: RecenteringIntentContext::default(),
        locality: RecenteringLocalityContext {
            disconnected_modules: 0,
            disconnected_package_pairs: 0,
            max_module_distance: Some(1),
            modifiers: Vec::new(),
            primary_package_share: Some(0.8),
            shape: BehavioralLocalityShape::CrossPackageLocalized,
            source_behaviors: 5,
            source_modules: 4,
            source_packages: 2,
            top_two_module_share: Some(0.6),
        },
        locality_cautions: Vec::new(),
        ownership_tensions: vec![
            ConceptOwnershipTension {
                kind: ConceptOwnershipTensionKind::SeedVsBehavior,
                observed_package: foreign_pkg.to_string(),
                seed_package: seed_pkg.to_string(),
                value: 1.0,
            },
            ConceptOwnershipTension {
                kind: ConceptOwnershipTensionKind::SeedVsRepresentation,
                observed_package: foreign_pkg.to_string(),
                seed_package: seed_pkg.to_string(),
                value: 0.8,
            },
        ],
        placement: CurrentArchitecturalPlacement {
            behavior_packages: vec![foreign_pkg.to_string(), seed_pkg.to_string()],
            evolution_center: None,
            implementation_centers: Vec::new(),
            representation_center: Some(foreign_pkg.to_string()),
            seed_package: seed_pkg.to_string(),
            semantic_center: Some(seed_pkg.to_string()),
            usage_center: Some(foreign_pkg.to_string()),
        },
        reference_shares: vec![
            PackageShareEntry {
                package: foreign_pkg.to_string(),
                share: 0.8,
            },
            PackageShareEntry {
                package: seed_pkg.to_string(),
                share: 0.2,
            },
        ],
        related_families: Vec::new(),
        representation_shares: vec![
            PackageShareEntry {
                package: foreign_pkg.to_string(),
                share: 0.8,
            },
            PackageShareEntry {
                package: seed_pkg.to_string(),
                share: 0.2,
            },
        ],
        seed: RecenteringSeedInfo {
            externally_used: true,
            kind: ConceptSeedKind::Interface,
            module: "packages/core/src/widget.ts".to_string(),
            package_public: true,
        },
        seed_import_sites: vec![PackageImportSites {
            package: foreign_pkg.to_string(),
            import_sites: 25,
        }],
        seed_incoming_edge_share: Some(0.5),
        source_couplings: Vec::new(),
    }
}

#[test]
fn detects_miscentered_candidate_and_intent_protection() {
    let policy = ConceptRecenteringPolicy::default();
    let facts = base_facts("@acme/core", "@acme/foreign");
    let candidate = assess_recentering(&facts, &policy).expect("expected candidate");

    assert_eq!(candidate.status, RecenteringStatus::Candidate);
    assert!(
        candidate
            .shapes
            .contains(&RecenteringCandidateShape::MisCentered)
    );
    assert!(
        candidate
            .shapes
            .contains(&RecenteringCandidateShape::RepresentationDrift)
    );
    assert!(
        candidate
            .tensions
            .contains(&RecenteringTension::DependencyMisalignment)
    );
    assert!(
        candidate
            .tensions
            .contains(&RecenteringTension::BoundaryFriction)
    );

    let mut protected_facts = facts;
    protected_facts.intent.seed_anchored = true;
    protected_facts.intent.anchor_reason = Some("public API".to_string());
    let protected = assess_recentering(&protected_facts, &policy).expect("expected protected");
    assert_eq!(protected.status, RecenteringStatus::Protected);
    assert!(
        protected
            .shapes
            .contains(&RecenteringCandidateShape::IntentProtected)
    );
}

#[test]
fn genuinely_spread_gates_behavioral_scatter_and_boundary_strained() {
    let policy = ConceptRecenteringPolicy::default();
    let mut facts = base_facts("@acme/core", "@acme/foreign");
    facts.locality.shape = BehavioralLocalityShape::CrossPackageDistributed;
    facts.behavior.by_package[1].strong = 2;
    facts.behavior.by_package[1].by_kind.return_count = 2;
    facts.behavior.strong = 6;
    facts.behavior.source = 7;
    facts.behavior.strong_modules = 4;
    facts.behavior.top_two_strong_module_share = Some(0.5);
    facts.history = Some(RecenteringHistoricalContext {
        cross_package_couplings: vec![RecenteringSourceCoupling {
            co_change_commits: 4,
            left: "packages/foreign/src/a.ts".to_string(),
            left_package: "@acme/foreign".to_string(),
            right: "packages/core/src/widget.ts".to_string(),
            right_package: "@acme/core".to_string(),
        }],
        evolution_center: None,
        hotspot_modules: 1,
        internal_source_couplings: 1,
    });

    let candidate = assess_recentering(&facts, &policy).expect("expected candidate");
    assert!(
        candidate
            .tensions
            .contains(&RecenteringTension::BehavioralScatter)
    );
    assert!(
        candidate
            .tensions
            .contains(&RecenteringTension::TemporalMisalignment)
    );
    assert!(
        candidate
            .shapes
            .contains(&RecenteringCandidateShape::BehaviorallyScattered)
    );
    assert!(
        candidate
            .shapes
            .contains(&RecenteringCandidateShape::BoundaryStrained)
    );

    facts.behavior.top_two_strong_module_share = Some(0.85);
    let concentrated = assess_recentering(&facts, &policy).expect("expected candidate");
    assert!(
        !concentrated
            .tensions
            .contains(&RecenteringTension::BehavioralScatter)
    );
    assert!(
        concentrated
            .cautions
            .iter()
            .any(|c| c.kind == RecenteringCautionKind::BehaviorallyConcentrated)
    );
}

#[test]
fn emits_zero_seed_incoming_edge_share_evidence() {
    let policy = ConceptRecenteringPolicy::default();
    let mut facts = base_facts("@acme/core", "@acme/foreign");
    facts.seed_incoming_edge_share = Some(0.0);
    let candidate = assess_recentering(&facts, &policy).expect("expected candidate");
    let zero_ev = candidate
        .evidence
        .iter()
        .find(|e| e.kind == "seed-module-incoming-edge-share")
        .expect("expected zero seed-module-incoming-edge-share evidence");
    assert_eq!(zero_ev.value, RecenteringEvidenceValue::Float(0.0));

    facts.seed_incoming_edge_share = Some(0.5);
    let with_share = assess_recentering(&facts, &policy).expect("expected candidate");
    let nonzero_ev = with_share
        .evidence
        .iter()
        .find(|e| e.kind == "seed-module-incoming-edge-share")
        .expect("expected nonzero seed-module-incoming-edge-share evidence");
    assert_eq!(nonzero_ev.value, RecenteringEvidenceValue::Float(0.5));
}
