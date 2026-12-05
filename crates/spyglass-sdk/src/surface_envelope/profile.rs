use rustc_hash::FxHashSet;
use serde::{Deserialize, Serialize};
use spyglass_core::config::AnalysisPolicy;
use spyglass_core::surface::profile::ArchitecturalProfileSignal;
use spyglass_core::surface::report::{SurfaceAnchor, SurfaceSummary};

use super::complexity::{LocalComplexityReportV35, MetricDistributionV35};
use super::dependencies::SurfaceDependenciesV35;
use super::gravity::{DependencyGravityReportV35, GravityNodeV35};
use super::opportunities::ReductionOpportunityV35;
use super::types::ReductionPlanV35;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalMaxP90V35 {
    pub max: usize,
    pub p90: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalComplexityProfileV35 {
    pub control_flow_decisions: MetricDistributionV35,
    pub decisions: MetricDistributionV35,
    pub functions_analyzed: usize,
    pub nesting: MetricDistributionV35,
    pub parameters: ArchitecturalMaxP90V35,
    pub statements: ArchitecturalMaxP90V35,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalGravityProfileV35 {
    pub cycle_member: bool,
    pub dependency_reach: f64,
    pub dependent_reach: f64,
    pub downstream_depth: usize,
    pub fan_in: usize,
    pub fan_out: usize,
    pub transitive_dependencies: usize,
    pub transitive_dependents: usize,
    pub upstream_depth: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalIntentProfileV35 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_reason: Option<String>,
    pub anchored: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub designed_exports: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publishable: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalProfileEvidenceV35 {
    pub metric: String,
    pub value: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalProfileSignalResultV35 {
    pub evidence: Vec<ArchitecturalProfileEvidenceV35>,
    pub signal: ArchitecturalProfileSignal,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalSurfaceProfileV35 {
    pub average_symbol_distribution: f64,
    pub consumer_packages: usize,
    pub declared_surface_ratio: f64,
    pub export_utilization: f64,
    pub external_surface_ratio: f64,
    pub externally_used_symbols: usize,
    pub module_only_exports: usize,
    pub package_public_symbols: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_consumer_share: Option<f64>,
    pub total_symbols: usize,
    pub unused_external_exports: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalProfileV35 {
    pub complexity: ArchitecturalComplexityProfileV35,
    pub gravity: ArchitecturalGravityProfileV35,
    pub intent: ArchitecturalIntentProfileV35,
    pub node: GravityNodeV35,
    pub signals: Vec<ArchitecturalProfileSignalResultV35>,
    pub surface: ArchitecturalSurfaceProfileV35,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalProfileReportV35 {
    pub target: ArchitecturalProfileV35,
}

#[allow(clippy::too_many_arguments)]
pub(super) fn build_architectural_profile_v35(
    dependency_gravity: &DependencyGravityReportV35,
    dependencies: &SurfaceDependenciesV35,
    summary: &SurfaceSummary,
    local_complexity: &LocalComplexityReportV35,
    opportunities: &[ReductionOpportunityV35],
    plans: &[ReductionPlanV35],
    anchor: Option<&SurfaceAnchor>,
    policy: &AnalysisPolicy,
) -> ArchitecturalProfileReportV35 {
    let target_g = &dependency_gravity.target;
    let gravity = ArchitecturalGravityProfileV35 {
        cycle_member: target_g.cycle.member,
        dependency_reach: target_g.reach.dependencies,
        dependent_reach: target_g.reach.dependents,
        downstream_depth: target_g.depth.downstream,
        fan_in: target_g.direct.fan_in,
        fan_out: target_g.direct.fan_out,
        transitive_dependencies: target_g.transitive.dependencies,
        transitive_dependents: target_g.transitive.dependents,
        upstream_depth: target_g.depth.upstream,
    };

    let primary_share = dependencies
        .primary_consumer
        .as_ref()
        .map(|p| p.reference_share);
    let surface = ArchitecturalSurfaceProfileV35 {
        average_symbol_distribution: dependencies.average_symbol_distribution,
        consumer_packages: dependencies.consumer_packages,
        declared_surface_ratio: summary.declared_surface_ratio,
        export_utilization: summary.export_utilization,
        external_surface_ratio: summary.external_surface_ratio,
        externally_used_symbols: summary.externally_used_symbols,
        module_only_exports: summary.module_only_exports,
        package_public_symbols: summary.package_public_symbols,
        primary_consumer_share: primary_share,
        total_symbols: summary.total_symbols,
        unused_external_exports: summary.unused_external_exports,
    };

    let lc_sum = &local_complexity.summary;
    let complexity = ArchitecturalComplexityProfileV35 {
        control_flow_decisions: lc_sum.control_flow_decisions.distribution,
        decisions: lc_sum.decisions.distribution,
        functions_analyzed: lc_sum.functions_analyzed,
        nesting: lc_sum.nesting.distribution,
        parameters: ArchitecturalMaxP90V35 {
            max: lc_sum.parameters.distribution.max,
            p90: lc_sum.parameters.distribution.p90,
        },
        statements: ArchitecturalMaxP90V35 {
            max: lc_sum.statements.distribution.max,
            p90: lc_sum.statements.distribution.p90,
        },
    };

    let mut reasons: FxHashSet<&str> = FxHashSet::default();
    for opp in opportunities {
        for c in &opp.cautions {
            reasons.insert(c.reason.as_str());
        }
    }
    for plan in plans {
        if let ReductionPlanV35::FoldPackage(p) = plan {
            for c in &p.cautions {
                reasons.insert(c.reason.as_str());
            }
        }
        for b in plan.blockers() {
            reasons.insert(b.reason.as_str());
        }
    }
    let intent = ArchitecturalIntentProfileV35 {
        anchor_reason: anchor.and_then(|a| a.reason.clone()),
        anchored: anchor.is_some(),
        designed_exports: reasons.contains("designed-exports").then_some(true),
        publishable: reasons.contains("publishable").then_some(true),
    };

    let gates = &policy.architectural_profiles;
    let mut signals: Vec<ArchitecturalProfileSignalResultV35> = Vec::new();
    let ev = |metric: &str, value: serde_json::Value| ArchitecturalProfileEvidenceV35 {
        metric: metric.to_owned(),
        value,
    };

    if gravity.fan_in >= gates.foundation_min_fan_in
        && gravity.fan_out <= gates.foundation_max_fan_out
        && gravity.dependent_reach > gravity.dependency_reach
    {
        signals.push(ArchitecturalProfileSignalResultV35 {
            evidence: vec![
                ev("fanIn", serde_json::json!(gravity.fan_in)),
                ev("fanOut", serde_json::json!(gravity.fan_out)),
                ev("dependentReach", serde_json::json!(gravity.dependent_reach)),
                ev(
                    "dependencyReach",
                    serde_json::json!(gravity.dependency_reach),
                ),
            ],
            signal: ArchitecturalProfileSignal::FoundationLike,
        });
    }

    if gravity.fan_in <= gates.integration_max_fan_in
        && gravity.fan_out >= gates.integration_min_fan_out
        && gravity.dependency_reach > gravity.dependent_reach
    {
        signals.push(ArchitecturalProfileSignalResultV35 {
            evidence: vec![
                ev("fanIn", serde_json::json!(gravity.fan_in)),
                ev("fanOut", serde_json::json!(gravity.fan_out)),
                ev(
                    "dependencyReach",
                    serde_json::json!(gravity.dependency_reach),
                ),
                ev("dependentReach", serde_json::json!(gravity.dependent_reach)),
            ],
            signal: ArchitecturalProfileSignal::IntegrationLike,
        });
    }

    if gravity.fan_in >= gates.shared_hub_min_fan_in
        && surface.consumer_packages >= gates.shared_hub_min_consumers
        && surface.average_symbol_distribution >= gates.shared_hub_min_avg_symbol_distribution
    {
        signals.push(ArchitecturalProfileSignalResultV35 {
            evidence: vec![
                ev("fanIn", serde_json::json!(gravity.fan_in)),
                ev(
                    "consumerPackages",
                    serde_json::json!(surface.consumer_packages),
                ),
                ev(
                    "averageSymbolDistribution",
                    serde_json::json!(surface.average_symbol_distribution),
                ),
            ],
            signal: ArchitecturalProfileSignal::SharedHubLike,
        });
    }

    if gravity.fan_in <= gates.leaf_max_fan_in
        && gravity.fan_out >= gates.leaf_min_fan_out
        && gravity.fan_out <= gates.leaf_max_fan_out
    {
        signals.push(ArchitecturalProfileSignalResultV35 {
            evidence: vec![
                ev("fanIn", serde_json::json!(gravity.fan_in)),
                ev("fanOut", serde_json::json!(gravity.fan_out)),
            ],
            signal: ArchitecturalProfileSignal::LeafLike,
        });
    }

    if surface.package_public_symbols >= gates.surface_heavy_min_public_symbols
        && surface.export_utilization <= gates.surface_heavy_max_export_utilization
    {
        signals.push(ArchitecturalProfileSignalResultV35 {
            evidence: vec![
                ev(
                    "packagePublicSymbols",
                    serde_json::json!(surface.package_public_symbols),
                ),
                ev(
                    "externallyUsedSymbols",
                    serde_json::json!(surface.externally_used_symbols),
                ),
                ev(
                    "exportUtilization",
                    serde_json::json!(surface.export_utilization),
                ),
            ],
            signal: ArchitecturalProfileSignal::SurfaceHeavy,
        });
    }

    if let Some(share_val) = primary_share {
        if surface.consumer_packages >= 1 && share_val >= gates.narrowly_consumed_min_primary_share
        {
            signals.push(ArchitecturalProfileSignalResultV35 {
                evidence: vec![
                    ev(
                        "consumerPackages",
                        serde_json::json!(surface.consumer_packages),
                    ),
                    ev("primaryConsumerShare", serde_json::json!(share_val)),
                ],
                signal: ArchitecturalProfileSignal::NarrowlyConsumed,
            });
        }

        if surface.consumer_packages >= gates.broadly_consumed_min_consumers
            && share_val < gates.broadly_consumed_max_primary_share
        {
            signals.push(ArchitecturalProfileSignalResultV35 {
                evidence: vec![
                    ev(
                        "consumerPackages",
                        serde_json::json!(surface.consumer_packages),
                    ),
                    ev("primaryConsumerShare", serde_json::json!(share_val)),
                    ev(
                        "averageSymbolDistribution",
                        serde_json::json!(surface.average_symbol_distribution),
                    ),
                ],
                signal: ArchitecturalProfileSignal::BroadlyConsumed,
            });
        }
    }

    ArchitecturalProfileReportV35 {
        target: ArchitecturalProfileV35 {
            complexity,
            gravity,
            intent,
            node: target_g.node.clone(),
            signals,
            surface,
        },
    }
}
