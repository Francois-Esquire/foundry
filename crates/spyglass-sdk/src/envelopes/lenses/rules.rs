use std::collections::BTreeMap;

use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use spyglass_core::config::facets::covers;
use spyglass_core::config::rules::{Rule, RuleEffect, canonical_rules};
use spyglass_core::lenses::rules::rule_meets_package;
use spyglass_core::ordering::sorted_unique;
use spyglass_core::surface::opportunities::ReductionOperation;

use crate::discovery::DiscoveredPackage;
use crate::surface_envelope::{InternalizeSymbolPlanV35, ReductionPlanV35, SurfaceReportV35};

use super::super::modules::SemanticsModuleIndexV5;
use super::super::places::{PlacesIndex, build_places_index, place_kind_of};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleMissing {
    pub package: String,
    pub rule: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleViolationPlanV1 {
    pub blockers: Vec<String>,
    pub id: String,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleViolationV1 {
    pub opportunity: String,
    pub package: String,
    pub place: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<RuleViolationPlanV1>,
    pub rule: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RulesEnvelope {
    pub missing: Vec<RuleMissing>,
    pub rules: Vec<Rule>,
    pub unmatched: Vec<usize>,
    pub violations: Vec<RuleViolationV1>,
}

#[must_use]
pub fn build_rules_envelope(
    rules: &[Rule],
    packages: &[DiscoveredPackage],
    surfaces: &BTreeMap<String, SurfaceReportV35>,
    module_index: &SemanticsModuleIndexV5,
) -> RulesEnvelope {
    if rules.is_empty() {
        return RulesEnvelope::default();
    }

    let subjects: Vec<&str> = rules.iter().map(|r| r.subject.as_str()).collect();
    let places = build_places_index(packages, surfaces, module_index, &subjects);
    build_rules_envelope_with_places(rules, packages, surfaces, &places)
}

pub(super) fn build_rules_envelope_with_places(
    rules: &[Rule],
    packages: &[DiscoveredPackage],
    surfaces: &BTreeMap<String, SurfaceReportV35>,
    places: &PlacesIndex,
) -> RulesEnvelope {
    let mut missing = Vec::new();
    let mut unmatched = Vec::new();
    let mut violations = Vec::new();

    let plans_by_pkg: FxHashMap<&str, FxHashMap<&str, &InternalizeSymbolPlanV35>> = surfaces
        .iter()
        .map(|(pkg_id, report)| {
            let by_id = report
                .plans
                .iter()
                .filter_map(|plan| match plan {
                    ReductionPlanV35::InternalizeSymbol(p) => Some((p.id.as_str(), p.as_ref())),
                    ReductionPlanV35::FoldPackage(_) => None,
                })
                .collect();
            (pkg_id.as_str(), by_id)
        })
        .collect();

    for (index, rule) in rules.iter().enumerate() {
        if place_kind_of(&rule.subject, places).is_none() {
            unmatched.push(index);
        }
        if rule.effect != RuleEffect::Require {
            continue;
        }
        for pkg in packages {
            if !rule_meets_package(&rule.subject, &pkg.path) {
                continue;
            }
            let Some(report) = surfaces.get(&pkg.id) else {
                missing.push(RuleMissing {
                    package: pkg.id.clone(),
                    rule: index,
                });
                continue;
            };
            let pkg_plans = plans_by_pkg.get(pkg.id.as_str());
            for opp in &report.opportunities {
                if opp.operation != ReductionOperation::InternalizeSymbol {
                    continue;
                }
                if !covers(&rule.subject, &opp.subject.id) {
                    continue;
                }
                let plan_id = format!("plan:{}", opp.id);
                let plan = pkg_plans
                    .and_then(|m| m.get(plan_id.as_str()).copied())
                    .map(|p| RuleViolationPlanV1 {
                        blockers: sorted_unique(p.blockers.iter().map(|b| b.reason.clone())),
                        id: p.id.clone(),
                        status: p.status.as_str().to_owned(),
                    });
                violations.push(RuleViolationV1 {
                    opportunity: opp.id.clone(),
                    package: pkg.id.clone(),
                    place: opp.subject.id.clone(),
                    plan,
                    rule: index,
                });
            }
        }
    }

    missing.sort_by(|a, b| a.rule.cmp(&b.rule).then_with(|| a.package.cmp(&b.package)));
    violations.sort_by(|a, b| {
        a.rule
            .cmp(&b.rule)
            .then_with(|| a.place.cmp(&b.place))
            .then_with(|| a.package.cmp(&b.package))
    });

    RulesEnvelope {
        missing,
        rules: canonical_rules(rules),
        unmatched,
        violations,
    }
}
