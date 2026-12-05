pub mod candidates;
pub mod impact;
pub mod miscentering;
pub mod review;
pub mod scenarios;

use serde::{Deserialize, Serialize};

pub use candidates::{
    BehaviorEvidenceKindCounts, ClassifiedParticipant, ConceptRecenteringPolicy,
    CurrentArchitecturalPlacement, DisconnectedPackagePair, IncomingModuleConcentration,
    MiscenteringDriftPolicy, MiscenteringExternalPolicy, MiscenteringGravityWeights,
    MiscenteringPolicy, MiscenteringSplitPolicy, ModuleImportSites, PackageImportSites,
    PackageShareEntry, RecenteringBehaviorEvidenceKind, RecenteringBehaviorModule,
    RecenteringBehaviorPackageRow, RecenteringBehaviorProfile, RecenteringBoundaryFrictionPolicy,
    RecenteringBoundaryUse, RecenteringCandidate, RecenteringCandidateInput,
    RecenteringCandidateShape, RecenteringCandidateSummary, RecenteringCandidatesGatePolicy,
    RecenteringCaution, RecenteringCautionKind, RecenteringDependencyMisalignmentPolicy,
    RecenteringDimension, RecenteringEvidence, RecenteringEvidenceSource, RecenteringEvidenceValue,
    RecenteringFacts, RecenteringHistoricalContext, RecenteringImpactPolicy,
    RecenteringImplementationScatterPolicy, RecenteringIntentContext, RecenteringLocalityContext,
    RecenteringReviewPolicy, RecenteringScatterPolicy, RecenteringScenariosPolicy,
    RecenteringSeedInfo, RecenteringShapeCounts, RecenteringSourceCoupling, RecenteringStatus,
    RecenteringSubject, RecenteringSubjectKind, RecenteringTemporalPolicy, RecenteringTension,
    RecenteringTensionCounts, RelatedFamily, RelatedFamilyRelation, RepresentationBoundaryContext,
    assess_recentering, classify_participants, collect_recentering_candidates,
    sort_recentering_candidates, summarize_candidates,
};
pub use impact::{
    BehaviorImpact, BoundaryImpact, BoundaryReduction, DeltaDirection, DependencyImpact,
    EvolutionImpact, HistoricalEvidenceAlignment, ImpactCertainty, ImplementationImpact,
    IntentCompatibility, IntentImpact, LocalityImpact, LocalityShapeTransition, LocalitySnapshot,
    PackageWeakCount, RepresentationImpact, ScenarioBehaviorPlacement, ScenarioBoundaryOutcome,
    ScenarioBoundaryState, ScenarioCertaintyCounts, ScenarioChangeEndpoint,
    ScenarioConstraintImpact, ScenarioDependencyEdge, ScenarioDirectionalDelta,
    ScenarioImpactAnalysis, ScenarioImpactEvidence, ScenarioImpactEvidenceSource,
    ScenarioImpactFacts, ScenarioImpactFinding, ScenarioImpactReport, ScenarioImpactStatus,
    ScenarioImpactSummary, ScenarioImpactUncertainty, ScenarioImpactUncertaintyKind,
    ScenarioImpactVector, ScenarioMetricDelta, ScenarioPreservation, ScenarioPreservationKind,
    ScenarioStructuralChange, ScenarioStructuralChangeKind, SeedImpactInfo, SurfaceConsumerImpact,
    SurfaceConsumerImpactKind, SurfaceImpact, analyze_scenario_impacts,
    derive_scenario_impact_facts, simulate_scenario_impact,
};
pub use miscentering::{
    DeclaredHome, GoverningBehavior, MiscenteredConceptFinding, MiscenteredConceptReport,
    MiscenteredConceptSummary, MiscenteringAssessedConcept, MiscenteringAssessment,
    MiscenteringCaution, MiscenteringCautionKind, MiscenteringEvidence, MiscenteringEvidenceKind,
    MiscenteringEvidenceValue, MiscenteringGravityFamily, MiscenteringOutcome,
    MiscenteringOutcomeCounts, MiscenteringSignal, MiscenteringSignalCounts, ObservedCenter,
    assess_miscentering, find_miscentered_concepts, governing_behavior,
};
pub use review::{
    ArchitecturalReviewDimension, ArchitecturalReviewDisposition, ArchitecturalReviewEvidence,
    ArchitecturalReviewReport, ArchitecturalReviewSummary, ArchitecturalReviewUncertainty,
    ArchitecturalReviewUncertaintyKind, ArchitecturalScenarioCharacter,
    ArchitecturalScenarioEffect, ArchitecturalScenarioReview, ArchitecturalTradeoff,
    DominatedScenario, ReviewEvidenceCompleteness, ReviewedScenario, ReviewedScenarioStatus,
    ScenarioComparison, ScenarioComparisonResult, ScenarioDimensionComparison,
    ScenarioDimensionRelation, TradeoffDimensionEntry, analyze_architectural_reviews,
    compare_scenario_impacts, review_scenario_set,
};
pub use scenarios::{
    CandidateCenterBuckets, PackageSupportingFamilies, RecenteringScenario,
    RecenteringScenarioEvidence, RecenteringScenarioEvidenceKind, RecenteringScenarioFinding,
    RecenteringScenarioKind, RecenteringScenarioReport, RecenteringScenarioSummary,
    ScenarioAnchorContext, ScenarioAnchorInfo, ScenarioBehaviorPackage, ScenarioBoundary,
    ScenarioCandidateCenter, ScenarioCandidateCenterReasons, ScenarioCaution, ScenarioCautionKind,
    ScenarioConstraint, ScenarioEvidenceConfidence, ScenarioEvidenceDetail,
    ScenarioEvidenceDirection, ScenarioFacts, ScenarioGenerationDiagnostics, ScenarioKindCounts,
    ScenarioPlacement, ScenarioResponsibility, ScenarioResponsibilityPlacement, ScenarioStatus,
    ScenariosPerFindingStats, SkippedScenarioOutcomes, analyze_recentering_scenarios,
    derive_scenario_facts, generate_recentering_scenarios,
};

pub(crate) fn percent(value: f64) -> String {
    format!("{}%", (value * 100.0).round() as i64)
}

pub(crate) fn edge_label(from: &str, to: &str) -> String {
    format!("{from} \u{2192} {to}")
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptRecenteringReport {
    pub candidates: Vec<RecenteringCandidate>,
    pub impacts: ScenarioImpactReport,
    pub miscentered: MiscenteredConceptReport,
    pub reviews: ArchitecturalReviewReport,
    pub scenarios: RecenteringScenarioReport,
    pub summary: RecenteringCandidateSummary,
    pub target: String,
}

pub type RecenteringCandidateReport = ConceptRecenteringReport;

#[must_use]
pub fn analyze_concept_recentering_candidates(
    input: &RecenteringCandidateInput<'_>,
    policy: &ConceptRecenteringPolicy,
) -> ConceptRecenteringReport {
    let target = input.ownership.target.as_str();
    let (collected, candidates, summary) = collect_recentering_candidates(input, policy);
    let miscentered = find_miscentered_concepts(target, &collected, input.anchors, policy);
    let scenarios =
        analyze_recentering_scenarios(target, &miscentered, &collected, input.anchors, policy);
    let impacts =
        analyze_scenario_impacts(&collected, &miscentered, &scenarios, input.anchors, policy);
    let reviews = analyze_architectural_reviews(&impacts, &scenarios, policy);

    ConceptRecenteringReport {
        candidates,
        impacts,
        miscentered,
        reviews,
        scenarios,
        summary,
        target: target.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::concepts::distribution::{
        ConceptDistributionPolicy, analyze_concept_distribution, attach_concept_distribution,
    };
    use crate::concepts::inventory::{
        ConceptEvidenceInput, ConceptEvidenceSource, ConceptInventoryPolicy,
        ConceptRelationshipKind, ConceptSurfaceInput, ConceptSymbolInput, SymbolKind,
        build_concept_inventory,
    };
    use crate::concepts::locality::{
        BehavioralLocalityPolicy, ConceptBehavioralLocalityInput, ModuleEdgeInput,
        analyze_concept_behavioral_locality,
    };
    use crate::concepts::overlap::{
        ConceptOverlapGeneration, ConceptOverlapReport, ConceptOverlapSummary, PairsGenerated,
    };
    use crate::concepts::ownership::{
        ConceptOwnershipInput, ConceptOwnershipPolicy, OwnershipDeclarationInput,
        analyze_concept_ownership,
    };
    use crate::surface::boundary_interactions::{
        BoundaryBreadth, BoundaryConcentration, BoundaryInteraction, BoundaryInteractionReport,
        BoundaryInteractionSummary, BoundaryInteractionTotals, BoundaryModuleContribution,
        BoundarySymbolsSummary, BoundaryUsageSummary, UsageNamespace,
    };
    use rustc_hash::FxHashMap;
    use std::collections::BTreeMap;

    #[test]
    fn runs_end_to_end_recentering_pipeline_and_serializes_cleanly() {
        let seed_id = "packages/core/src/order.ts#Order";
        let symbols = vec![ConceptSymbolInput {
            id: seed_id.to_string(),
            name: "Order".to_string(),
            kind: SymbolKind::Interface,
            declaration_file: "packages/core/src/order.ts".to_string(),
            declaration_package: "@acme/core".to_string(),
            start_line: 1,
            exported: true,
        }];
        let surface = vec![ConceptSurfaceInput {
            id: seed_id.to_string(),
            exported: true,
            package_public: true,
            external_references: 6,
            external_import_sites: 3,
        }];
        let mut evidence = Vec::new();
        let mut declarations_by_file: BTreeMap<
            String,
            BTreeMap<String, OwnershipDeclarationInput>,
        > = BTreeMap::new();
        let mut package_by_file: FxHashMap<String, String> = FxHashMap::default();
        package_by_file.insert(
            "packages/core/src/order.ts".to_string(),
            "@acme/core".to_string(),
        );

        let mut module_edges = Vec::new();
        for (idx, fn_name) in [
            "buildOrder",
            "cloneOrder",
            "normalizeOrder",
            "hydrateOrder",
            "mergeOrder",
        ]
        .iter()
        .enumerate()
        {
            let file = format!("packages/orders/src/op{idx}.ts");
            package_by_file.insert(file.clone(), "@acme/orders".to_string());
            module_edges.push(ModuleEdgeInput {
                from_file: file.clone(),
                to_file: "packages/core/src/order.ts".to_string(),
            });
            declarations_by_file
                .entry(file.clone())
                .or_default()
                .insert(
                    (*fn_name).to_string(),
                    OwnershipDeclarationInput {
                        bodied_members: None,
                        contract_like: false,
                        end_line: 10,
                        kind: "function".to_string(),
                        name: (*fn_name).to_string(),
                        start_line: 1,
                    },
                );
            evidence.push(ConceptEvidenceInput {
                file: file.clone(),
                package: "@acme/orders".to_string(),
                kind: ConceptRelationshipKind::ReturnType,
                line: 2,
                source: Some(ConceptEvidenceSource {
                    symbol_id: format!("{file}#{fn_name}"),
                    name: (*fn_name).to_string(),
                    kind: SymbolKind::Function,
                }),
                target_id: seed_id.to_string(),
            });
        }

        let mut inventory = build_concept_inventory(
            "@acme/core",
            &symbols,
            &surface,
            &evidence,
            &ConceptInventoryPolicy::default(),
        );
        let dist =
            analyze_concept_distribution(&inventory, None, &ConceptDistributionPolicy::default());
        attach_concept_distribution(&mut inventory, &dist);

        let overlap = ConceptOverlapReport {
            candidates: Vec::new(),
            generation: ConceptOverlapGeneration {
                candidates: 0,
                indexed_declarations: 1,
                pairs_compared: 0,
                pairs_generated: PairsGenerated::default(),
                seeds: 1,
            },
            summary: ConceptOverlapSummary::default(),
            target: "@acme/core".to_string(),
        };

        let ownership = analyze_concept_ownership(
            &ConceptOwnershipInput {
                target: "@acme/core",
                inventory: &inventory,
                overlap: &overlap,
                declarations_by_file: &declarations_by_file,
                package_by_file: &package_by_file,
                architecture_signals: &[],
                anchor: None,
                temporal: None,
            },
            &ConceptOwnershipPolicy::default(),
        );

        let module_roles = FxHashMap::default();
        let locality = analyze_concept_behavioral_locality(
            &ConceptBehavioralLocalityInput {
                target: "@acme/core",
                inventory: &inventory,
                overlap: &overlap,
                ownership: &ownership,
                package_by_file: &package_by_file,
                module_edges: &module_edges,
                module_roles: &module_roles,
                anchor: None,
                temporal: None,
            },
            &BehavioralLocalityPolicy::default(),
        );

        let boundary_interactions = BoundaryInteractionReport {
            target: "@acme/core".to_string(),
            summary: BoundaryInteractionSummary {
                incoming: BoundaryInteractionTotals {
                    packages: 1,
                    module_edges: 5,
                    import_sites: 5,
                    references: Some(5),
                    symbols: 1,
                },
                outgoing: BoundaryInteractionTotals {
                    packages: 0,
                    module_edges: 0,
                    import_sites: 0,
                    references: Some(0),
                    symbols: 0,
                },
                through_paths: 0,
            },
            incoming: vec![BoundaryInteraction {
                from: "@acme/orders".to_string(),
                to: "@acme/core".to_string(),
                module_edges: 5,
                import_sites: 5,
                symbols: BoundarySymbolsSummary {
                    distinct: 1,
                    package_public: Some(1),
                    references: Some(5),
                    references_per_symbol: Some(5.0),
                },
                usage: BoundaryUsageSummary {
                    namespace: UsageNamespace::Type,
                    type_only_symbols: 1,
                    value_only_symbols: 0,
                    both_symbols: 0,
                },
                surface_coverage: Some(1.0),
                breadth: BoundaryBreadth {
                    source_modules: 5,
                    destination_modules: 1,
                },
                concentration: BoundaryConcentration {
                    source_module_share: 0.2,
                    destination_module_share: 1.0,
                },
                source_modules: (0..5)
                    .map(|idx| BoundaryModuleContribution {
                        module: format!("packages/orders/src/op{idx}.ts"),
                        module_edges: 1,
                        import_sites: 1,
                        references: Some(1),
                        symbols: 1,
                        share: 0.2,
                    })
                    .collect(),
                destination_modules: vec![BoundaryModuleContribution {
                    module: "packages/core/src/order.ts".to_string(),
                    module_edges: 5,
                    import_sites: 5,
                    references: Some(5),
                    symbols: 1,
                    share: 1.0,
                }],
            }],
            outgoing: Vec::new(),
        };

        let report = analyze_concept_recentering_candidates(
            &RecenteringCandidateInput {
                inventory: &inventory,
                overlap: &overlap,
                ownership: &ownership,
                locality: &locality,
                boundary_interactions: &boundary_interactions,
                incoming_concentration: &[IncomingModuleConcentration {
                    module: "packages/core/src/order.ts".to_string(),
                    share: 1.0,
                }],
                anchors: &[],
            },
            &ConceptRecenteringPolicy::default(),
        );

        assert_eq!(report.summary.evaluated, 1);
        assert_eq!(report.candidates.len(), 1);
        assert_eq!(report.miscentered.findings.len(), 1);
        assert_eq!(report.scenarios.findings.len(), 1);
        assert_eq!(report.impacts.findings.len(), 1);
        assert_eq!(report.reviews.reviews.len(), 1);

        let json = serde_json::to_value(&report).expect("serializes to JSON");
        assert!(json["candidates"].is_array());
        assert!(json["miscentered"]["findings"].is_array());
        assert!(json["scenarios"]["findings"].is_array());
        assert!(json["impacts"]["findings"].is_array());
        assert!(json["reviews"]["reviews"].is_array());
    }
}
