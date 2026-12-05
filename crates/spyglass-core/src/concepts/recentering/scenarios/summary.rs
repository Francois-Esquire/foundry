use std::collections::BTreeMap;

use crate::concepts::recentering::miscentering::MiscenteredConceptReport;
use crate::ordering::nearest_rank_usize;

use super::types::{
    CandidateCenterBuckets, RecenteringScenario, RecenteringScenarioFinding,
    RecenteringScenarioKind, RecenteringScenarioSummary, ScenarioConstraint, ScenarioKindCounts,
    ScenarioResponsibility, ScenarioStatus, ScenariosPerFindingStats, SkippedScenarioOutcomes,
};

pub(super) fn summarize_scenarios(
    findings: &[RecenteringScenarioFinding],
    miscentered: &MiscenteredConceptReport,
) -> RecenteringScenarioSummary {
    let all: Vec<&RecenteringScenario> = findings.iter().flat_map(|f| f.scenarios.iter()).collect();
    let mut by_kind = ScenarioKindCounts::default();
    let mut by_destination: BTreeMap<String, usize> = BTreeMap::new();

    for &scenario in &all {
        by_kind.increment(scenario.kind);
        if scenario.kind == RecenteringScenarioKind::PreserveCurrent {
            continue;
        }
        let destination = match scenario.kind {
            RecenteringScenarioKind::RehomeSemanticCenter => {
                scenario.proposed.semantic_center.clone()
            }
            RecenteringScenarioKind::RehomeBehavior
            | RecenteringScenarioKind::ConsolidateBehavior => scenario
                .proposed
                .responsibilities
                .iter()
                .find(|row| row.responsibility == ScenarioResponsibility::DomainBehavior)
                .and_then(|row| row.packages.first().cloned())
                .unwrap_or_else(|| scenario.proposed.semantic_center.clone()),
            RecenteringScenarioKind::FormalizeRepresentationBoundary
            | RecenteringScenarioKind::SplitResponsibility => {
                let mut pkgs: Vec<&str> = scenario
                    .proposed
                    .responsibilities
                    .iter()
                    .filter(|row| {
                        matches!(
                            row.responsibility,
                            ScenarioResponsibility::Implementation
                                | ScenarioResponsibility::Conversion
                        )
                    })
                    .flat_map(|row| row.packages.iter().map(String::as_str))
                    .filter(|&pkg| pkg != scenario.current.semantic_center.as_str())
                    .collect();
                pkgs.sort();
                pkgs.join("+")
            }
            RecenteringScenarioKind::PreserveCurrent => String::new(),
        };
        if !destination.is_empty() {
            *by_destination.entry(destination).or_insert(0) += 1;
        }
    }

    let status_count = |value: ScenarioStatus| all.iter().filter(|s| s.status == value).count();
    let center_counts: Vec<usize> = findings.iter().map(|f| f.candidate_centers.len()).collect();
    let mut per_finding: Vec<usize> = findings.iter().map(|f| f.scenarios.len()).collect();
    per_finding.sort();

    RecenteringScenarioSummary {
        baseline_only: findings
            .iter()
            .filter(|f| {
                f.scenarios
                    .iter()
                    .all(|s| s.kind == RecenteringScenarioKind::PreserveCurrent)
            })
            .count(),
        blocked: status_count(ScenarioStatus::Blocked),
        blocked_by_anchor: all
            .iter()
            .filter(|s| {
                s.status == ScenarioStatus::Blocked
                    && s.constraints
                        .iter()
                        .any(|c| matches!(c, ScenarioConstraint::Anchor { .. }))
            })
            .count(),
        by_destination,
        by_kind,
        candidate_centers: CandidateCenterBuckets {
            one: center_counts.iter().filter(|&&c| c <= 1).count(),
            two: center_counts.iter().filter(|&&c| c == 2).count(),
            three_plus: center_counts.iter().filter(|&&c| c >= 3).count(),
        },
        constrained: status_count(ScenarioStatus::Constrained),
        constrained_by_incomplete_evidence: all
            .iter()
            .filter(|s| {
                s.constraints
                    .iter()
                    .any(|c| matches!(c, ScenarioConstraint::StructuralConformanceUnknown { .. }))
            })
            .count(),
        findings: findings.len(),
        findings_with_alternatives: findings
            .iter()
            .filter(|f| {
                f.scenarios
                    .iter()
                    .any(|s| s.kind != RecenteringScenarioKind::PreserveCurrent)
            })
            .count(),
        plausible: status_count(ScenarioStatus::Plausible),
        scenarios: all.len(),
        scenarios_per_finding: ScenariosPerFindingStats {
            max: per_finding.last().copied().unwrap_or(0),
            p50: nearest_rank_usize(&per_finding, 0.5),
            p90: nearest_rank_usize(&per_finding, 0.9),
        },
        skipped: SkippedScenarioOutcomes {
            aligned: miscentered.summary.outcomes.aligned,
            behavior_light: miscentered.summary.outcomes.behavior_light,
            unclear: miscentered.summary.outcomes.unclear,
            usage_only: miscentered.summary.outcomes.usage_only,
        },
    }
}
