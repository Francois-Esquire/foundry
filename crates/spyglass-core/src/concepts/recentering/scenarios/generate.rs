use indexmap::IndexMap;
use rustc_hash::FxHashSet;

use crate::concepts::recentering::candidates::ConceptRecenteringPolicy;
use crate::concepts::recentering::miscentering::MiscenteringSignal;
use crate::concepts::recentering::percent;
use crate::ordering::js_locale_compare;

use super::drafts::{Draft, GeneratorContext};
use super::placement::{
    candidate_centers, canonical_placement, confidence_of, current_placement, diff_placement,
};
use super::types::{
    RecenteringScenario, RecenteringScenarioEvidence, RecenteringScenarioEvidenceKind,
    RecenteringScenarioFinding, RecenteringScenarioKind, ScenarioAnchorContext,
    ScenarioBehaviorPackage, ScenarioCaution, ScenarioCautionKind, ScenarioEvidenceDetail,
    ScenarioEvidenceDirection, ScenarioFacts, ScenarioGenerationDiagnostics, ScenarioStatus,
};

fn build_baseline_draft(
    ctx: &GeneratorContext<'_>,
    policy: &ConceptRecenteringPolicy,
    home_behavior_share: f64,
    home_representation: f64,
) -> Draft {
    let s_policy = &policy.scenarios;
    let facts = ctx.facts;
    let home = facts.home.as_str();
    let home_center = ctx.center_of(home);
    let home_anchor = ctx.anchor_of(home);

    let mut baseline = Draft {
        blocked: false,
        cautions: Vec::new(),
        constraints: Vec::new(),
        destination: home.to_string(),
        kind: RecenteringScenarioKind::PreserveCurrent,
        proposed: ctx.current.clone(),
        rationale: Vec::new(),
    };
    if let Some(anchor) = home_anchor {
        baseline.rationale.push(GeneratorContext::evidence(
            RecenteringScenarioEvidenceKind::Anchor,
            ScenarioEvidenceDirection::Preserve,
            ScenarioEvidenceDetail::String(
                anchor
                    .reason
                    .clone()
                    .unwrap_or_else(|| "anchored package".to_string()),
            ),
            Some(home),
        ));
    }
    if home_behavior_share >= s_policy.min_observed_center_share {
        baseline.rationale.push(GeneratorContext::evidence(
            RecenteringScenarioEvidenceKind::GoverningBehaviorCenter,
            ScenarioEvidenceDirection::Preserve,
            ScenarioEvidenceDetail::String(format!(
                "{} of governing behavior stays home",
                percent(home_behavior_share)
            )),
            Some(home),
        ));
    }
    if home_center.and_then(|c| c.reasons.representation).is_some() {
        baseline.rationale.push(GeneratorContext::evidence(
            RecenteringScenarioEvidenceKind::RepresentationCenter,
            ScenarioEvidenceDirection::Preserve,
            ScenarioEvidenceDetail::String(format!(
                "{} of representations",
                percent(home_representation)
            )),
            Some(home),
        ));
    }
    for boundary in &facts.boundaries {
        baseline.rationale.push(GeneratorContext::evidence(
            RecenteringScenarioEvidenceKind::ConversionBoundary,
            ScenarioEvidenceDirection::Preserve,
            ScenarioEvidenceDetail::String(format!(
                "{} converts in {}",
                boundary.concept.name,
                boundary.converter_packages.join(", ")
            )),
            Some(&boundary.package),
        ));
    }
    if facts.implementation_centers.len() >= 2 {
        baseline.rationale.push(GeneratorContext::evidence(
            RecenteringScenarioEvidenceKind::ImplementationCenter,
            ScenarioEvidenceDirection::Preserve,
            ScenarioEvidenceDetail::String(format!(
                "{} parallel implementation centers",
                facts.implementation_centers.len()
            )),
            None,
        ));
    }
    if facts.public_contract {
        baseline.rationale.push(GeneratorContext::evidence(
            RecenteringScenarioEvidenceKind::PublicContract,
            ScenarioEvidenceDirection::Preserve,
            ScenarioEvidenceDetail::String("package-public and consumed outside".to_string()),
            Some(home),
        ));
    }
    if facts.finding.signal == MiscenteringSignal::SplitGravity {
        let mut split_labels: Vec<String> = ctx
            .foreign_behavior
            .iter()
            .copied()
            .chain(facts.behavior.iter().filter(|row| row.package == home))
            .filter(|row| row.governing_share >= s_policy.min_observed_center_share)
            .map(|row| format!("{} {}", row.package, percent(row.governing_share)))
            .collect();
        split_labels.sort();
        baseline.rationale.push(GeneratorContext::evidence(
            RecenteringScenarioEvidenceKind::LocalizedCurrentSplit,
            ScenarioEvidenceDirection::Preserve,
            ScenarioEvidenceDetail::String(split_labels.join(", ")),
            None,
        ));
    }
    if let Some(strongest_foreign) = ctx.foreign_behavior.first() {
        baseline.cautions.push(ScenarioCaution {
            detail: format!(
                "{} holds {} of governing behavior",
                strongest_foreign.package,
                percent(strongest_foreign.governing_share)
            ),
            kind: ScenarioCautionKind::CounterEvidence,
        });
    }
    baseline
}

fn deduplicate_drafts(drafts: Vec<Draft>) -> (IndexMap<String, Draft>, usize) {
    let mut by_placement: IndexMap<String, Draft> = IndexMap::new();
    let mut deduplicated = 0usize;
    let rationale_key = |item: &RecenteringScenarioEvidence| -> String {
        format!(
            "{}|{}|{}",
            item.kind.as_str(),
            item.package.as_deref().unwrap_or(""),
            item.detail.key_string()
        )
    };
    for draft in drafts {
        let key = canonical_placement(&draft.proposed);
        if let Some(kept) = by_placement.get_mut(&key) {
            deduplicated += 1;
            let mut seen_rationale: FxHashSet<String> =
                kept.rationale.iter().map(rationale_key).collect();
            for item in draft.rationale {
                let serialized = rationale_key(&item);
                if seen_rationale.insert(serialized) {
                    kept.rationale.push(item);
                }
            }
            let seen_cautions: FxHashSet<String> =
                kept.cautions.iter().map(|c| c.detail.clone()).collect();
            for item in draft.cautions {
                if !seen_cautions.contains(&item.detail) {
                    kept.cautions.push(item);
                }
            }
        } else {
            by_placement.insert(key, draft);
        }
    }
    (by_placement, deduplicated)
}

#[must_use]
pub fn generate_recentering_scenarios(
    facts: &ScenarioFacts,
    policy: &ConceptRecenteringPolicy,
) -> RecenteringScenarioFinding {
    let s_policy = &policy.scenarios;
    let finding = &facts.finding;
    let home = facts.home.as_str();
    let centers = candidate_centers(facts, policy);
    let current = current_placement(facts);

    let mut foreign_behavior: Vec<&ScenarioBehaviorPackage> = facts
        .behavior
        .iter()
        .filter(|row| row.package != home && row.governing > 0)
        .collect();
    foreign_behavior.sort_by(|a, b| {
        b.governing_share
            .total_cmp(&a.governing_share)
            .then_with(|| js_locale_compare(&a.package, &b.package))
    });

    let ctx = GeneratorContext {
        facts,
        centers: &centers,
        current: &current,
        foreign_behavior,
    };

    let home_behavior_share = ctx.behavior_of(home).map_or(0.0, |r| r.governing_share);
    let home_representation = facts
        .representation_shares
        .iter()
        .find(|row| row.package == home)
        .map_or(0.0, |row| row.share);
    let anchored_centers: Vec<String> = centers
        .iter()
        .filter(|c| c.anchored)
        .map(|c| c.package.clone())
        .collect();
    let home_anchor = ctx.anchor_of(home);

    let mut drafts: Vec<Draft> = vec![build_baseline_draft(
        &ctx,
        policy,
        home_behavior_share,
        home_representation,
    )];

    let top = finding
        .observed_centers
        .iter()
        .find(|center| center.target != home);
    let semantic_rehome_allowed = finding.signal == MiscenteringSignal::ExternalGravity
        || (finding.signal == MiscenteringSignal::BoundaryDrift && s_policy.allow_weak_rehome);
    ctx.push_rehome_semantic_center(
        top,
        semantic_rehome_allowed,
        home_representation,
        home_behavior_share,
        &mut drafts,
    );
    ctx.push_rehome_behavior(top, &mut drafts);
    ctx.push_consolidate_behavior(policy, &mut drafts);
    ctx.push_formalize_representation_boundary(&mut drafts);
    ctx.push_split_responsibility(&mut drafts);

    let proposed_count = drafts.len();
    drafts.sort_by(|a, b| {
        a.kind
            .cmp(&b.kind)
            .then_with(|| js_locale_compare(&a.destination, &b.destination))
    });

    let (by_placement, deduplicated) = deduplicate_drafts(drafts);
    let unique_count = by_placement.len();
    let scenarios: Vec<RecenteringScenario> = by_placement
        .into_values()
        .take(s_policy.max_scenarios_per_finding)
        .map(|draft| {
            let (affected, preserved) = diff_placement(&current, &draft.proposed);
            let status = if draft.blocked {
                ScenarioStatus::Blocked
            } else if !draft.constraints.is_empty() {
                ScenarioStatus::Constrained
            } else {
                ScenarioStatus::Plausible
            };
            let confidence = confidence_of(draft.kind, &draft.rationale, &draft.constraints);
            let id = format!(
                "{}::{}::{}",
                finding.id,
                draft.kind.as_str(),
                canonical_placement(&draft.proposed)
            );
            RecenteringScenario {
                affected_responsibilities: affected,
                anchor_context: ScenarioAnchorContext {
                    anchored_centers: anchored_centers.clone(),
                    home_anchored: home_anchor.is_some(),
                },
                cautions: draft.cautions,
                confidence,
                constraints: draft.constraints,
                current: current.clone(),
                finding_id: finding.id.clone(),
                id,
                kind: draft.kind,
                preserved_responsibilities: preserved,
                proposed: draft.proposed,
                rationale: draft.rationale,
                status,
                subject: finding.concept.clone(),
            }
        })
        .collect();

    let truncated = unique_count.saturating_sub(scenarios.len());
    let has_alternatives = scenarios
        .iter()
        .any(|s| s.kind != RecenteringScenarioKind::PreserveCurrent);
    let no_alternative_reason = if has_alternatives {
        None
    } else if proposed_count > 1 {
        Some("every alternative collapsed into the current arrangement".to_string())
    } else if centers.len() <= 1 {
        Some("no candidate center beyond the declared home".to_string())
    } else {
        Some("no observed center meets the generation gates".to_string())
    };
    let blocked = scenarios
        .iter()
        .filter(|s| s.status == ScenarioStatus::Blocked)
        .count();

    RecenteringScenarioFinding {
        candidate_centers: centers.clone(),
        diagnostics: ScenarioGenerationDiagnostics {
            blocked,
            centers_considered: centers.len(),
            deduplicated,
            no_alternative_reason,
            proposed: proposed_count,
            truncated,
        },
        finding_id: finding.id.clone(),
        scenarios,
        signal: finding.signal,
        subject: finding.concept.clone(),
    }
}
