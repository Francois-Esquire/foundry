use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::distribution::ConceptPackagePresence;
use crate::concepts::inventory::{ConceptRelationshipKind, ConceptSeedKind};
use crate::concepts::overlap::ConceptIdentity;
use crate::discovery::FileKind;

use super::*;

#[test]
fn assesses_divergent_ownership_centers_tensions_and_anchor_conflict() {
    let policy = ConceptOwnershipPolicy::default();

    let mut source_rep_kinds_a = BTreeMap::new();
    source_rep_kinds_a.insert(FileKind::Source, 1);
    let mut source_rep_kinds_b = BTreeMap::new();
    source_rep_kinds_b.insert(FileKind::Source, 5);

    let mut beh_kinds_b = BTreeMap::new();
    beh_kinds_b.insert(
        FileKind::Source,
        BehaviorKindCounts {
            contract: 6,
            implementation: 0,
        },
    );

    let facts = OwnershipFacts {
        anchor: Some(OwnershipAnchorNotice {
            reason: Some("core domain contract".into()),
        }),
        architecture_signals: vec!["foundation-like".into()],
        behavior: ConceptBehaviorDistribution {
            by_package: vec![ConceptBehaviorPackageSummary {
                package: "@acme/engine".into(),
                functions: 6,
                methods: 0,
                constructors: 0,
                contract: 6,
                implementation: 0,
                share: 1.0,
                kinds: beh_kinds_b,
            }],
            contract_total: 6,
            participants: Vec::new(),
            total: 6,
        },
        concept: ConceptIdentity {
            file: "packages/core/src/task.ts".into(),
            id: "packages/core/src/task.ts#Task".into(),
            in_target: true,
            kind: ConceptSeedKind::Interface,
            name: "Task".into(),
            package: "@acme/core".into(),
        },
        contract_like: true,
        conversions: Vec::new(),
        evolution: None,
        overlap: Vec::new(),
        packages: vec![
            ConceptPackagePresence {
                implementations: 0,
                package: "@acme/core".into(),
                references: 1,
                relationship_kinds: Vec::new(),
                representations: 1,
                seed: true,
            },
            ConceptPackagePresence {
                implementations: 0,
                package: "@acme/engine".into(),
                references: 9,
                relationship_kinds: vec![ConceptRelationshipKind::ParameterType],
                representations: 5,
                seed: false,
            },
        ],
        reference_total: 10,
        representation_kinds: vec![
            ConceptRepresentationKinds {
                kinds: source_rep_kinds_a,
                package: "@acme/core".into(),
            },
            ConceptRepresentationKinds {
                kinds: source_rep_kinds_b,
                package: "@acme/engine".into(),
            },
        ],
        representation_total: 6,
    };

    let result = assess_ownership(&facts, &policy);
    assert_eq!(result.alignment, OwnershipAlignment::Divergent);
    assert_eq!(result.center.semantic.as_deref(), Some("@acme/core"));
    assert_eq!(
        result.center.representation.as_deref(),
        Some("@acme/engine")
    );
    assert_eq!(result.center.behavior.as_deref(), Some("@acme/engine"));
    assert_eq!(result.center.usage.as_deref(), Some("@acme/engine"));

    let tension_kinds: Vec<ConceptOwnershipTensionKind> =
        result.tensions.iter().map(|t| t.kind).collect();
    assert_eq!(
        tension_kinds,
        vec![
            ConceptOwnershipTensionKind::SeedVsRepresentation,
            ConceptOwnershipTensionKind::SeedVsBehavior,
            ConceptOwnershipTensionKind::UsageVsSemanticCenter,
            ConceptOwnershipTensionKind::AnchorVsObservedCenter,
        ]
    );

    let caution_kinds: Vec<OwnershipCautionKind> = result.cautions.iter().map(|c| c.kind).collect();
    assert_eq!(
        caution_kinds,
        vec![
            OwnershipCautionKind::SparseHistory,
            OwnershipCautionKind::AnchoredSeed,
            OwnershipCautionKind::NoImplementationEvidence,
        ]
    );
}

#[test]
fn marks_insufficient_evidence_when_below_support_gates() {
    let policy = ConceptOwnershipPolicy::default();
    let facts = OwnershipFacts {
        anchor: None,
        architecture_signals: Vec::new(),
        behavior: ConceptBehaviorDistribution::default(),
        concept: ConceptIdentity {
            file: "packages/core/src/a.ts".into(),
            id: "packages/core/src/a.ts#A".into(),
            in_target: true,
            kind: ConceptSeedKind::Type,
            name: "A".into(),
            package: "@acme/core".into(),
        },
        contract_like: false,
        conversions: Vec::new(),
        evolution: None,
        overlap: Vec::new(),
        packages: vec![ConceptPackagePresence {
            implementations: 0,
            package: "@acme/core".into(),
            references: 1,
            relationship_kinds: Vec::new(),
            representations: 1,
            seed: true,
        }],
        reference_total: 1,
        representation_kinds: Vec::new(),
        representation_total: 1,
    };
    let result = assess_ownership(&facts, &policy);
    assert_eq!(result.alignment, OwnershipAlignment::InsufficientEvidence);
    assert!(result.center.semantic.is_none());
    assert!(result.tensions.is_empty());
}

#[test]
fn emits_zeroed_evolution_entry_when_temporal_available_with_no_commits() {
    use crate::concepts::distribution::{
        ConceptDistributionPolicy, analyze_concept_distribution, attach_concept_distribution,
    };
    use crate::concepts::inventory::{
        ConceptInventoryPolicy, ConceptSurfaceInput, ConceptSymbolInput, SymbolKind,
        build_concept_inventory,
    };
    use crate::concepts::overlap::{
        ConceptOverlapPolicy, analyze_concept_overlap, generate_overlap_pairs,
    };

    let mut inventory = build_concept_inventory(
        "@s/a",
        &[ConceptSymbolInput {
            id: "apps/a/src/index.ts#Tile".into(),
            name: "Tile".into(),
            kind: SymbolKind::Interface,
            declaration_file: "apps/a/src/index.ts".into(),
            declaration_package: "@s/a".into(),
            start_line: 1,
            exported: true,
        }],
        &[ConceptSurfaceInput {
            id: "apps/a/src/index.ts#Tile".into(),
            exported: true,
            package_public: true,
            external_references: 0,
            external_import_sites: 0,
        }],
        &[],
        &ConceptInventoryPolicy::default(),
    );
    let dist =
        analyze_concept_distribution(&inventory, None, &ConceptDistributionPolicy::default());
    attach_concept_distribution(&mut inventory, &dist);

    let overlap_policy = ConceptOverlapPolicy::default();
    let plan = generate_overlap_pairs("@s/a", &[], &[], &inventory, None, &overlap_policy);
    let overlap = analyze_concept_overlap(&plan, &inventory, None, &[], &overlap_policy);

    let empty_decls = BTreeMap::new();
    let empty_pkgs = FxHashMap::default();
    let temporal = TemporalOwnershipInput {
        churn_available: true,
        commits_by_file: FxHashMap::default(),
        hotspots_available: true,
        hotspots: Vec::new(),
        change_coupling_available: true,
        file_pairs: Vec::new(),
        aggregator_files: FxHashSet::default(),
    };

    let report = analyze_concept_ownership(
        &ConceptOwnershipInput {
            target: "@s/a",
            inventory: &inventory,
            overlap: &overlap,
            declarations_by_file: &empty_decls,
            package_by_file: &empty_pkgs,
            architecture_signals: &[],
            anchor: None,
            temporal: Some(&temporal),
        },
        &ConceptOwnershipPolicy::default(),
    );

    assert_eq!(report.concepts.len(), 1);
    let evolution = report.concepts[0]
        .evolution
        .as_ref()
        .expect("evolution should be Some when temporal is available");
    assert_eq!(evolution.len(), 1);
    assert_eq!(evolution[0].package, "@s/a");
    assert_eq!(evolution[0].commits, 0);
    assert_eq!(evolution[0].changed_representation_files, 0);
    assert_eq!(evolution[0].support, 0);
    assert!(evolution[0].couplings.is_empty());
    assert!(evolution[0].hotspots.is_empty());
}
