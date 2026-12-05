use serde::{Deserialize, Serialize};
use spyglass_core::ordering::{clamp01, js_locale_compare};
use spyglass_core::surface::opportunities::{OpportunityCaution, ReductionOperation};

use super::dependencies::SurfaceDependenciesV35;
use super::symbols::SurfaceSymbolV35;
use super::types::SurfaceCoreInputV35;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EvidenceSignificanceV35 {
    Strong,
    Supporting,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReductionEvidenceV35 {
    pub metric: String,
    pub significance: EvidenceSignificanceV35,
    pub value: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EstimatedReductionV35 {
    pub metric: String,
    pub value: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReductionSubjectTypeV35 {
    Symbol,
    Package,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReductionSubjectV35 {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: ReductionSubjectTypeV35,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReductionOpportunityV35 {
    pub cautions: Vec<OpportunityCaution>,
    pub estimated_reduction: Vec<EstimatedReductionV35>,
    pub evidence: Vec<ReductionEvidenceV35>,
    pub evidence_confidence: f64,
    pub id: String,
    pub operation: ReductionOperation,
    pub subject: ReductionSubjectV35,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<ReductionSubjectV35>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedGateV35 {
    pub actual: serde_json::Value,
    pub expected: serde_json::Value,
    pub gate: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IneligibleOperationV35 {
    pub failed_gates: Vec<FailedGateV35>,
    pub operation: ReductionOperation,
}

const fn operation_severity(op: ReductionOperation) -> u8 {
    match op {
        ReductionOperation::FoldPackage => 0,
        ReductionOperation::InternalizeSymbol => 1,
        ReductionOperation::PreserveSharedBoundary => 2,
    }
}

pub(super) fn build_opportunities_v35(
    input: &SurfaceCoreInputV35<'_>,
    symbols: &[SurfaceSymbolV35],
    dependencies: &SurfaceDependenciesV35,
) -> (Vec<ReductionOpportunityV35>, Vec<IneligibleOperationV35>) {
    let pkg = input.pkg;
    let opp_policy = &input.policy.opportunities;
    let dep_policy = &input.policy.dependency;
    let boundary_name = pkg.name.as_deref().unwrap_or(pkg.path.as_str());

    let mut opportunities: Vec<ReductionOpportunityV35> = symbols
        .iter()
        .filter(|sym| {
            sym.package_public && sym.external_references + sym.external_import_sites == 0
        })
        .map(|sym| ReductionOpportunityV35 {
            cautions: Vec::new(),
            estimated_reduction: vec![EstimatedReductionV35 {
                metric: "publicExports".to_owned(),
                value: 1,
            }],
            evidence: vec![
                ReductionEvidenceV35 {
                    metric: "packagePublic".to_owned(),
                    significance: EvidenceSignificanceV35::Strong,
                    value: serde_json::json!(true),
                },
                ReductionEvidenceV35 {
                    metric: "externalReferences".to_owned(),
                    significance: EvidenceSignificanceV35::Strong,
                    value: serde_json::json!(0),
                },
                ReductionEvidenceV35 {
                    metric: "externalConsumers".to_owned(),
                    significance: EvidenceSignificanceV35::Strong,
                    value: serde_json::json!(0),
                },
            ],
            evidence_confidence: 1.0,
            id: format!("internalize-symbol:{}", sym.id),
            operation: ReductionOperation::InternalizeSymbol,
            subject: ReductionSubjectV35 {
                id: sym.id.clone(),
                name: sym.name.clone(),
                kind: ReductionSubjectTypeV35::Symbol,
            },
            summary: format!(
                "{} is an unused external export — no external references or consumers; it could leave the public surface.",
                sym.name
            ),
            target: None,
        })
        .collect();

    let mut ineligible_operations: Vec<IneligibleOperationV35> = Vec::new();

    if dependencies.consumer_packages > 0 {
        if dependencies.consumer_packages != opp_policy.fold_required_consumers {
            ineligible_operations.push(IneligibleOperationV35 {
                failed_gates: vec![FailedGateV35 {
                    actual: serde_json::json!(dependencies.consumer_packages),
                    expected: serde_json::json!(opp_policy.fold_required_consumers),
                    gate: "single-consumer".to_owned(),
                }],
                operation: ReductionOperation::FoldPackage,
            });
        } else if let Some(primary) = dependencies.incoming.first() {
            let one_way = !dependencies
                .outgoing
                .iter()
                .any(|dep| dep.package == primary.package);
            let narrowness_denom = opp_policy.fold_narrow_distribution_ceiling - 1.0;
            let narrowness = if narrowness_denom > 0.0 {
                clamp01(
                    (opp_policy.fold_narrow_distribution_ceiling
                        - dependencies.average_symbol_distribution)
                        / narrowness_denom,
                )
            } else if dependencies.average_symbol_distribution
                <= opp_policy.fold_narrow_distribution_ceiling
            {
                1.0
            } else {
                0.0
            };
            let evidence_confidence = opp_policy.fold_weight_single_consumer
                + opp_policy.fold_weight_reference_concentration * primary.reference_share
                + opp_policy.fold_weight_surface_concentration * primary.surface_share
                + opp_policy.fold_weight_narrow_distribution * narrowness
                + if one_way {
                    opp_policy.fold_weight_one_way_dependency
                } else {
                    0.0
                };

            let strong_share = |s: f64| {
                if s >= dep_policy.high_share {
                    EvidenceSignificanceV35::Strong
                } else {
                    EvidenceSignificanceV35::Supporting
                }
            };
            let evidence = vec![
                ReductionEvidenceV35 {
                    metric: "consumerPackages".to_owned(),
                    significance: EvidenceSignificanceV35::Strong,
                    value: serde_json::json!(1),
                },
                ReductionEvidenceV35 {
                    metric: "referenceConcentration".to_owned(),
                    significance: strong_share(primary.reference_share),
                    value: serde_json::json!(primary.reference_share),
                },
                ReductionEvidenceV35 {
                    metric: "surfaceConcentration".to_owned(),
                    significance: strong_share(primary.surface_share),
                    value: serde_json::json!(primary.surface_share),
                },
                ReductionEvidenceV35 {
                    metric: "averageSymbolDistribution".to_owned(),
                    significance: EvidenceSignificanceV35::Supporting,
                    value: serde_json::json!(dependencies.average_symbol_distribution),
                },
                ReductionEvidenceV35 {
                    metric: "oneWayDependency".to_owned(),
                    significance: EvidenceSignificanceV35::Supporting,
                    value: serde_json::json!(one_way),
                },
            ];

            let mut cautions = Vec::new();
            if !one_way {
                cautions.push(OpportunityCaution {
                    detail: format!(
                        "{boundary_name} and {} depend on each other.",
                        primary.package
                    ),
                    reason: "dependency-cycle".to_owned(),
                });
            }
            if pkg.explicitly_publishable {
                cautions.push(OpportunityCaution {
                    detail: "Package appears independently publishable (\"private\": false)."
                        .to_owned(),
                    reason: "publishable".to_owned(),
                });
            }
            if pkg.export_subpaths.len() > 1 {
                cautions.push(OpportunityCaution {
                    detail: format!(
                        "Package declares {} exports subpaths, suggesting an intentionally designed boundary.",
                        pkg.export_subpaths.len()
                    ),
                    reason: "designed-exports".to_owned(),
                });
            }

            let exported = symbols.iter().filter(|s| s.package_public).count();
            opportunities.push(ReductionOpportunityV35 {
                cautions,
                estimated_reduction: vec![
                    EstimatedReductionV35 {
                        metric: "packageBoundaries".to_owned(),
                        value: 1,
                    },
                    EstimatedReductionV35 {
                        metric: "potentiallyInternalizedExports".to_owned(),
                        value: exported,
                    },
                    EstimatedReductionV35 {
                        metric: "dependencyEdges".to_owned(),
                        value: 1,
                    },
                ],
                evidence,
                evidence_confidence,
                id: format!("fold-package:{boundary_name}"),
                operation: ReductionOperation::FoldPackage,
                subject: ReductionSubjectV35 {
                    id: boundary_name.to_owned(),
                    name: boundary_name.to_owned(),
                    kind: ReductionSubjectTypeV35::Package,
                },
                summary: format!(
                    "{boundary_name} currently behaves primarily as an internal subsystem of {}; consider folding it in while preserving internal module boundaries.",
                    primary.package
                ),
                target: Some(ReductionSubjectV35 {
                    id: primary.package.clone(),
                    name: primary.package.clone(),
                    kind: ReductionSubjectTypeV35::Package,
                }),
            });
        }

        let mut preserve_failed: Vec<FailedGateV35> = Vec::new();
        if dependencies.consumer_packages < opp_policy.preserve_min_consumers {
            preserve_failed.push(FailedGateV35 {
                actual: serde_json::json!(dependencies.consumer_packages),
                expected: serde_json::json!(opp_policy.preserve_min_consumers),
                gate: "minimum-consumers".to_owned(),
            });
        }
        if let Some(primary) = &dependencies.primary_consumer
            && primary.reference_share >= opp_policy.preserve_max_primary_reference_share
        {
            preserve_failed.push(FailedGateV35 {
                actual: serde_json::json!(primary.reference_share),
                expected: serde_json::json!(format!(
                    "< {}",
                    opp_policy.preserve_max_primary_reference_share
                )),
                gate: "primary-reference-share".to_owned(),
            });
        }

        if !preserve_failed.is_empty() {
            ineligible_operations.push(IneligibleOperationV35 {
                failed_gates: preserve_failed,
                operation: ReductionOperation::PreserveSharedBoundary,
            });
        } else if let Some(primary) = dependencies.incoming.first() {
            let fan_denom = (dep_policy.high_fan_in.saturating_sub(1)).max(1) as f64;
            let broadness_denom = opp_policy.preserve_broad_distribution_ceiling - 1.0;
            let broadness = if broadness_denom > 0.0 {
                clamp01((dependencies.average_symbol_distribution - 1.0) / broadness_denom)
            } else if dependencies.average_symbol_distribution > 1.0 {
                1.0
            } else {
                0.0
            };
            let evidence_confidence = opp_policy.preserve_weight_multiple_consumers
                * clamp01((dependencies.incoming.len().saturating_sub(1)) as f64 / fan_denom)
                + opp_policy.preserve_weight_low_concentration * (1.0 - primary.reference_share)
                + opp_policy.preserve_weight_broad_distribution * broadness;
            opportunities.push(ReductionOpportunityV35 {
                cautions: Vec::new(),
                estimated_reduction: Vec::new(),
                evidence: vec![
                    ReductionEvidenceV35 {
                        metric: "consumerPackages".to_owned(),
                        significance: EvidenceSignificanceV35::Strong,
                        value: serde_json::json!(dependencies.incoming.len()),
                    },
                    ReductionEvidenceV35 {
                        metric: "referenceConcentration".to_owned(),
                        significance: EvidenceSignificanceV35::Strong,
                        value: serde_json::json!(primary.reference_share),
                    },
                    ReductionEvidenceV35 {
                        metric: "averageSymbolDistribution".to_owned(),
                        significance: EvidenceSignificanceV35::Supporting,
                        value: serde_json::json!(dependencies.average_symbol_distribution),
                    },
                ],
                evidence_confidence,
                id: format!("preserve-shared-boundary:{boundary_name}"),
                operation: ReductionOperation::PreserveSharedBoundary,
                subject: ReductionSubjectV35 {
                    id: boundary_name.to_owned(),
                    name: boundary_name.to_owned(),
                    kind: ReductionSubjectTypeV35::Package,
                },
                summary: format!(
                    "{boundary_name} exposes independently consumed surface across {} packages; the existing package boundary appears meaningful.",
                    dependencies.incoming.len()
                ),
                target: None,
            });
        }
    }

    opportunities.sort_by(|a, b| {
        operation_severity(a.operation)
            .cmp(&operation_severity(b.operation))
            .then_with(|| b.evidence_confidence.total_cmp(&a.evidence_confidence))
            .then_with(|| js_locale_compare(&a.subject.name, &b.subject.name))
    });

    (opportunities, ineligible_operations)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use spyglass_core::config::AnalysisPolicy;
    use spyglass_core::evolution::churn::{
        ChurnReport, GitHistoryUnavailableReason, WorkspaceModuleGraph,
    };
    use spyglass_core::surface::boundary_interactions::UsageNamespace;
    use spyglass_core::surface::dependencies::PrimaryConsumer;
    use spyglass_core::surface::report::SurfaceTarget;

    use crate::discovery::DiscoveredPackage;
    use crate::envelopes::SemanticsDeclaredDependenciesV5;

    use super::super::dependencies::{PackageConsumerV35, SurfaceDependenciesV35};
    use super::*;

    fn test_package() -> DiscoveredPackage {
        DiscoveredPackage {
            id: "@acme/core".to_owned(),
            name: Some("@acme/core".to_owned()),
            path: "packages/core".to_owned(),
            boundary_type: "package".to_owned(),
            explicitly_publishable: false,
            export_subpaths: vec![".".to_owned()],
            entrypoints: Vec::new(),
            files: Vec::new(),
            declared_dependencies: SemanticsDeclaredDependenciesV5::default(),
        }
    }

    fn test_consumer(pkg: &str, share: f64) -> PackageConsumerV35 {
        PackageConsumerV35 {
            import_sites: 1,
            module_edges: Vec::new(),
            package: pkg.to_owned(),
            reference_share: share,
            references: 1,
            surface_share: share,
            symbols: Vec::new(),
            symbols_used: 1,
            usage_namespace: UsageNamespace::Value,
        }
    }

    #[test]
    fn distribution_ceiling_of_one_produces_finite_scores_without_nan() {
        let pkg = test_package();
        let all_packages = vec![pkg.clone()];
        let target = SurfaceTarget {
            name: Some("@acme/core".to_owned()),
            boundary_type: "package".to_owned(),
            path: "packages/core".to_owned(),
        };
        let churn = ChurnReport::Unavailable {
            reason: GitHistoryUnavailableReason::NotCollected,
        };
        let module_graph = WorkspaceModuleGraph::default();
        let package_gravity = BTreeMap::new();
        let module_gravity = BTreeMap::new();
        let mut policy = AnalysisPolicy::default();
        policy.opportunities.fold_narrow_distribution_ceiling = 1.0;
        policy.opportunities.preserve_broad_distribution_ceiling = 1.0;

        let input = SurfaceCoreInputV35 {
            pkg: &pkg,
            all_packages: &all_packages,
            target: &target,
            anchor: None,
            churn: &churn,
            pkg_facts: None,
            local_facts: None,
            file_imports: None,
            workspace_files: None,
            package_patterns: &[],
            module_graph: &module_graph,
            package_gravity: &package_gravity,
            module_gravity: &module_gravity,
            policy: &policy,
        };

        let fold_deps = SurfaceDependenciesV35 {
            average_symbol_distribution: 1.0,
            consumer_packages: 1,
            dependency_packages: 0,
            incoming: vec![test_consumer("@acme/app", 1.0)],
            outgoing: Vec::new(),
            primary_consumer: Some(PrimaryConsumer {
                package: "@acme/app".to_owned(),
                reference_share: 1.0,
                surface_share: 1.0,
            }),
            shape_signals: Vec::new(),
        };
        let (fold_opps, _) = build_opportunities_v35(&input, &[], &fold_deps);
        let fold = fold_opps
            .iter()
            .find(|o| o.operation == ReductionOperation::FoldPackage)
            .expect("fold opportunity");
        assert!(fold.evidence_confidence.is_finite());
        assert!((0.0..=1.0).contains(&fold.evidence_confidence));

        let preserve_deps = SurfaceDependenciesV35 {
            average_symbol_distribution: 1.0,
            consumer_packages: 3,
            dependency_packages: 0,
            incoming: vec![
                test_consumer("@acme/a", 0.4),
                test_consumer("@acme/b", 0.3),
                test_consumer("@acme/c", 0.3),
            ],
            outgoing: Vec::new(),
            primary_consumer: Some(PrimaryConsumer {
                package: "@acme/a".to_owned(),
                reference_share: 0.4,
                surface_share: 0.4,
            }),
            shape_signals: Vec::new(),
        };
        let (preserve_opps, _) = build_opportunities_v35(&input, &[], &preserve_deps);
        let preserve = preserve_opps
            .iter()
            .find(|o| o.operation == ReductionOperation::PreserveSharedBoundary)
            .expect("preserve opportunity");
        assert!(preserve.evidence_confidence.is_finite());
        assert!((0.0..=1.0).contains(&preserve.evidence_confidence));
    }
}
