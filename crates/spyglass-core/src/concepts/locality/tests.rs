use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::distribution::{
    ConceptDistributionPolicy, analyze_concept_distribution, attach_concept_distribution,
};
use crate::concepts::inventory::{
    ConceptEvidenceInput, ConceptEvidenceSource, ConceptInventoryPolicy, ConceptRelationshipKind,
    ConceptSeedKind, ConceptSymbolInput, SymbolKind, build_concept_inventory,
};
use crate::concepts::overlap::{
    ConceptAssignability, ConceptConversion, ConceptIdentity, ConceptOverlapCandidate,
    ConceptOverlapDimension, ConceptOverlapGeneration, ConceptOverlapReport, ConceptOverlapShape,
    ConceptOverlapSummary,
};
use crate::concepts::ownership::{
    ConceptOwnershipInput, ConceptOwnershipPolicy, OwnershipDeclarationInput,
    analyze_concept_ownership,
};
use crate::discovery::{FileKind, ModuleRoleKind};

use super::assess::{TaggedParticipant, build_behavior_map, primary_share_leader};
use super::traversal::{Distances, adjacency_of, measure_distance};
use super::*;

fn sample_concept(kind: ConceptSeedKind) -> ConceptIdentity {
    ConceptIdentity {
        file: "packages/core/src/task.ts".into(),
        id: "packages/core/src/task.ts#Task".into(),
        in_target: true,
        kind,
        name: "Task".into(),
        package: "@acme/core".into(),
    }
}

#[test]
fn classifies_behavior_light_local_and_cross_package_distributed_with_modifiers() {
    let policy = BehavioralLocalityPolicy::default();

    let light = assess_locality(
        LocalityFacts {
            anchored: false,
            behavior: ConceptBehaviorMap::default(),
            change_surface: ConceptChangeSurface::default(),
            concentration: ConceptBehaviorConcentration::default(),
            concept: sample_concept(ConceptSeedKind::Interface),
            distribution: ConceptLocalityDistribution::default(),
            halo: ConceptReferenceHalo {
                modules: 6,
                packages: 2,
                references: 12,
            },
            span: ConceptBehaviorSpan::default(),
            temporal: None,
            traversal: ConceptTraversalContext {
                center_distances: Vec::new(),
                disconnected_modules: 0,
                disconnected_package_pairs: 0,
                max_module_distance: None,
                max_package_distance: None,
                module_distances: Vec::new(),
                origin: ConceptTraversalOrigin {
                    package: "@acme/core".into(),
                    module: "packages/core/src/task.ts".into(),
                },
                package_distances: Vec::new(),
                participating_modules: Vec::new(),
                participating_packages: Vec::new(),
            },
            contract_without_implementations: true,
            foreign_source_behavior: false,
        },
        &policy,
    );
    assert_eq!(light.shape.primary, BehavioralLocalityShape::BehaviorLight);
    assert!(light.shape.modifiers.is_empty());
    assert_eq!(
        light.cautions[0].kind,
        BehavioralLocalityCautionKind::StructuralConformanceUnobserved
    );

    let distributed = assess_locality(
        LocalityFacts {
            anchored: false,
            behavior: ConceptBehaviorMap {
                by_module: vec![
                    ConceptBehaviorModule {
                        behaviors: 3,
                        contract_behaviors: 0,
                        conversion_behaviors: 0,
                        implementation_behaviors: 3,
                        kind: FileKind::Source,
                        module: "packages/a/src/impl.ts".into(),
                        package: "@acme/a".into(),
                        role: Some(ModuleRoleKind::Internal),
                    },
                    ConceptBehaviorModule {
                        behaviors: 3,
                        contract_behaviors: 0,
                        conversion_behaviors: 0,
                        implementation_behaviors: 3,
                        kind: FileKind::Source,
                        module: "packages/b/src/impl.ts".into(),
                        package: "@acme/b".into(),
                        role: Some(ModuleRoleKind::Internal),
                    },
                ],
                by_package: Vec::new(),
                other: 0,
                source: 6,
                story: 0,
                test: 0,
                total: 6,
            },
            change_surface: ConceptChangeSurface::default(),
            concentration: ConceptBehaviorConcentration::default(),
            concept: sample_concept(ConceptSeedKind::Interface),
            distribution: ConceptLocalityDistribution::default(),
            halo: ConceptReferenceHalo {
                modules: 2,
                packages: 2,
                references: 4,
            },
            span: ConceptBehaviorSpan {
                boundary_edges: Vec::new(),
                module_count: 6,
                package_boundary_count: 0,
                package_count: 3,
                source_module_count: 6,
                source_package_count: 3,
            },
            temporal: None,
            traversal: ConceptTraversalContext {
                center_distances: Vec::new(),
                disconnected_modules: 1,
                disconnected_package_pairs: 0,
                max_module_distance: Some(2),
                max_package_distance: Some(1),
                module_distances: Vec::new(),
                origin: ConceptTraversalOrigin {
                    package: "@acme/core".into(),
                    module: "packages/core/src/task.ts".into(),
                },
                package_distances: Vec::new(),
                participating_modules: Vec::new(),
                participating_packages: Vec::new(),
            },
            contract_without_implementations: false,
            foreign_source_behavior: true,
        },
        &policy,
    );
    assert_eq!(
        distributed.shape.primary,
        BehavioralLocalityShape::CrossPackageDistributed
    );
    assert_eq!(
        distributed.shape.modifiers,
        vec![BehavioralLocalityModifier::ParallelImplementations]
    );
    assert!(
        distributed
            .cautions
            .iter()
            .any(|c| c.kind == BehavioralLocalityCautionKind::DisconnectedStaticPath)
    );
}

#[test]
fn tracks_bfs_distances_and_aggregator_mediation() {
    let edges = vec![
        ("a.ts".to_string(), "index.ts".to_string()),
        ("index.ts".to_string(), "b.ts".to_string()),
    ];
    let mut aggregators = FxHashSet::default();
    aggregators.insert("index.ts".to_string());
    let mut dist = Distances::new(adjacency_of(edges), Some(&aggregators));

    let d = measure_distance(&mut dist, "a.ts", "b.ts", true);
    assert_eq!(d.outward, Some(2));
    assert_eq!(d.inward, None);
    assert_eq!(d.via_aggregator, Some(true));

    let direct = measure_distance(&mut dist, "a.ts", "index.ts", true);
    assert_eq!(direct.outward, Some(1));
    assert_eq!(direct.via_aggregator, Some(false));
}

#[test]
fn preserves_edge_insertion_order_for_equal_length_diamond_bfs_paths() {
    let mut aggregators = FxHashSet::default();
    aggregators.insert("z-barrel.ts".to_string());

    let agg_first = vec![
        ("start.ts".to_string(), "z-barrel.ts".to_string()),
        ("start.ts".to_string(), "a-direct.ts".to_string()),
        ("z-barrel.ts".to_string(), "end.ts".to_string()),
        ("a-direct.ts".to_string(), "end.ts".to_string()),
    ];
    let mut dist_agg_first = Distances::new(adjacency_of(agg_first), Some(&aggregators));
    let d1 = measure_distance(&mut dist_agg_first, "start.ts", "end.ts", true);
    assert_eq!(d1.outward, Some(2));
    assert_eq!(d1.via_aggregator, Some(true));

    let direct_first = vec![
        ("start.ts".to_string(), "a-direct.ts".to_string()),
        ("start.ts".to_string(), "z-barrel.ts".to_string()),
        ("a-direct.ts".to_string(), "end.ts".to_string()),
        ("z-barrel.ts".to_string(), "end.ts".to_string()),
    ];
    let mut dist_direct_first = Distances::new(adjacency_of(direct_first), Some(&aggregators));
    let d2 = measure_distance(&mut dist_direct_first, "start.ts", "end.ts", true);
    assert_eq!(d2.outward, Some(2));
    assert_eq!(d2.via_aggregator, Some(false));
}

#[test]
fn uses_js_locale_compare_for_by_module_and_primary_share_leader_tie_breaks() {
    let participants = vec![
        TaggedParticipant {
            file: "src/Button.ts".into(),
            kind: FileKind::Source,
            package: "@p/a-b".into(),
            roles: vec![BehaviorRole::Contract],
        },
        TaggedParticipant {
            file: "src/api.ts".into(),
            kind: FileKind::Source,
            package: "@p/a_b".into(),
            roles: vec![BehaviorRole::Contract],
        },
    ];
    let roles = FxHashMap::default();
    let map = build_behavior_map(&participants, &roles);

    let modules: Vec<&str> = map.by_module.iter().map(|m| m.module.as_str()).collect();
    assert_eq!(modules, vec!["src/api.ts", "src/Button.ts"]);

    let packages: Vec<&str> = map.by_package.iter().map(|p| p.package.as_str()).collect();
    assert_eq!(packages, vec!["@p/a_b", "@p/a-b"]);

    let (leader, share) = primary_share_leader(&[
        ("src/Button.ts".into(), Some(0.5)),
        ("src/api.ts".into(), Some(0.5)),
    ]);
    assert_eq!(leader.as_deref(), Some("src/api.ts"));
    assert_eq!(share, Some(0.5));
}

#[test]
fn merges_conversion_participants_with_existing_and_deduplicates_new_ones() {
    let mut inventory = build_concept_inventory(
        "@acme/core",
        &[ConceptSymbolInput {
            id: "packages/core/src/task.ts#Task".into(),
            name: "Task".into(),
            kind: SymbolKind::Interface,
            declaration_file: "packages/core/src/task.ts".into(),
            declaration_package: "@acme/core".into(),
            start_line: 1,
            exported: true,
        }],
        &[],
        &[ConceptEvidenceInput {
            file: "packages/core/src/map.ts".into(),
            package: "@acme/core".into(),
            kind: ConceptRelationshipKind::ReturnType,
            line: 3,
            source: Some(ConceptEvidenceSource {
                symbol_id: "packages/core/src/map.ts#toTask".into(),
                name: "toTask".into(),
                kind: SymbolKind::Function,
            }),
            target_id: "packages/core/src/task.ts#Task".into(),
        }],
        &ConceptInventoryPolicy::default(),
    );
    let dist =
        analyze_concept_distribution(&inventory, None, &ConceptDistributionPolicy::default());
    attach_concept_distribution(&mut inventory, &dist);

    let overlap = ConceptOverlapReport {
        target: "@acme/core".into(),
        generation: ConceptOverlapGeneration::default(),
        summary: ConceptOverlapSummary::default(),
        candidates: vec![ConceptOverlapCandidate {
            assignability: Some(ConceptAssignability::Both),
            bidirectional_conversion: false,
            conversions: vec![
                ConceptConversion {
                    file: "packages/core/src/map.ts".into(),
                    from: "packages/other/src/dto.ts#TaskDto".into(),
                    function: "toTask".into(),
                    to: "packages/core/src/task.ts#Task".into(),
                },
                ConceptConversion {
                    file: "packages/other/src/convert.ts".into(),
                    from: "packages/core/src/task.ts#Task".into(),
                    function: "fromTask".into(),
                    to: "packages/other/src/dto.ts#TaskDto".into(),
                },
                ConceptConversion {
                    file: "packages/other/src/convert.ts".into(),
                    from: "packages/core/src/task.ts#Task".into(),
                    function: "fromTask".into(),
                    to: "packages/other/src/dto.ts#TaskDto".into(),
                },
            ],
            cross_package: true,
            dimensions: vec![
                ConceptOverlapDimension::Name,
                ConceptOverlapDimension::Conversion,
            ],
            distribution_context: None,
            evidence: Vec::new(),
            left: sample_concept(ConceptSeedKind::Interface),
            name: None,
            right: ConceptIdentity {
                file: "packages/other/src/dto.ts".into(),
                id: "packages/other/src/dto.ts#TaskDto".into(),
                in_target: false,
                kind: ConceptSeedKind::Interface,
                name: "TaskDto".into(),
                package: "@acme/other".into(),
            },
            shapes: vec![ConceptOverlapShape::ConversionPair],
            structure: None,
            temporal_context: None,
            usage: None,
        }],
    };

    let mut decls_by_file: BTreeMap<String, BTreeMap<String, OwnershipDeclarationInput>> =
        BTreeMap::new();
    let mut map_decls = BTreeMap::new();
    map_decls.insert(
        "toTask".to_string(),
        OwnershipDeclarationInput {
            bodied_members: None,
            contract_like: false,
            end_line: 6,
            kind: "function".into(),
            name: "toTask".into(),
            start_line: 3,
        },
    );
    decls_by_file.insert("packages/core/src/map.ts".into(), map_decls);

    let mut pkg_by_file = FxHashMap::default();
    pkg_by_file.insert("packages/core/src/task.ts".into(), "@acme/core".into());
    pkg_by_file.insert("packages/core/src/map.ts".into(), "@acme/core".into());
    pkg_by_file.insert("packages/other/src/convert.ts".into(), "@acme/other".into());

    let ownership = analyze_concept_ownership(
        &ConceptOwnershipInput {
            target: "@acme/core",
            inventory: &inventory,
            overlap: &overlap,
            declarations_by_file: &decls_by_file,
            package_by_file: &pkg_by_file,
            architecture_signals: &[],
            anchor: None,
            temporal: None,
        },
        &ConceptOwnershipPolicy::default(),
    );

    let report = analyze_concept_behavioral_locality(
        &ConceptBehavioralLocalityInput {
            target: "@acme/core",
            inventory: &inventory,
            overlap: &overlap,
            ownership: &ownership,
            package_by_file: &pkg_by_file,
            module_edges: &[],
            module_roles: &FxHashMap::default(),
            anchor: None,
            temporal: None,
        },
        &BehavioralLocalityPolicy::default(),
    );

    assert_eq!(report.concepts.len(), 1);
    let concept = &report.concepts[0];
    assert_eq!(concept.behavior.total, 2);
    assert_eq!(concept.change_surface.converter_modules, 2);
}
