mod evidence;
mod signals;
mod types;

use rustc_hash::FxHashSet;

use crate::concepts::ownership::OwnershipAnchor;
use crate::ordering::js_locale_compare;

use super::candidates::{
    ConceptRecenteringPolicy, PackageShareEntry, RecenteringBoundaryUse, RecenteringFacts,
};

use evidence::{build_cautions, build_evidence, format_summary};
use signals::{
    GravityCenters, SignalContext, SignalDetection, compute_gravity_centers, detect_signal,
    is_contract_kind, points_at,
};

pub use signals::governing_behavior;
pub use types::{
    DeclaredHome, GoverningBehavior, MiscenteredConceptFinding, MiscenteredConceptReport,
    MiscenteredConceptSummary, MiscenteringAssessedConcept, MiscenteringAssessment,
    MiscenteringCaution, MiscenteringCautionKind, MiscenteringEvidence, MiscenteringEvidenceKind,
    MiscenteringEvidenceValue, MiscenteringGravityFamily, MiscenteringOutcome,
    MiscenteringOutcomeCounts, MiscenteringSignal, MiscenteringSignalCounts, ObservedCenter,
};

#[must_use]
pub fn assess_miscentering(
    facts: &RecenteringFacts,
    anchors: &[OwnershipAnchor],
    policy: &ConceptRecenteringPolicy,
) -> MiscenteringAssessment {
    let m_policy = &policy.miscentering;
    let home = facts.placement.seed_package.as_str();
    let anchored: FxHashSet<&str> = anchors.iter().map(|a| a.target.as_str()).collect();
    let contract = is_contract_kind(facts.seed.kind);

    let governing = governing_behavior(facts);
    let governing_total: usize = governing.iter().map(|row| row.count).sum();
    let foreign_adapters: usize = governing
        .iter()
        .filter(|row| row.package != home)
        .map(|row| row.adapters)
        .sum();
    let behavior_shares: Vec<PackageShareEntry> = if governing_total == 0 {
        Vec::new()
    } else {
        governing
            .iter()
            .filter(|row| row.count > 0)
            .map(|row| PackageShareEntry {
                package: row.package.clone(),
                share: row.count as f64 / governing_total as f64,
            })
            .collect()
    };

    let import_total: usize = facts
        .seed_import_sites
        .iter()
        .map(|row| row.import_sites)
        .sum();
    let dependency_shares: Vec<PackageShareEntry> = if import_total == 0 {
        Vec::new()
    } else {
        facts
            .seed_import_sites
            .iter()
            .map(|row| PackageShareEntry {
                package: row.package.clone(),
                share: row.import_sites as f64 / import_total as f64,
            })
            .collect()
    };

    let GravityCenters {
        gravity_families,
        weights,
        centers,
        home_gravity,
        top,
    } = compute_gravity_centers(facts, &behavior_shares, home, &anchored, m_policy);

    if governing_total < policy.candidates.min_strong_behaviors {
        return MiscenteringAssessment {
            finding: None,
            outcome: MiscenteringOutcome::BehaviorLight,
        };
    }
    let Some(top) = top else {
        return MiscenteringAssessment {
            finding: None,
            outcome: MiscenteringOutcome::Aligned,
        };
    };

    let min_share = m_policy.min_family_share;
    let evolution_center = facts.placement.evolution_center.as_deref();
    let crossings: Vec<&RecenteringBoundaryUse> = facts
        .boundaries
        .iter()
        .filter(|boundary| {
            !boundary.concept_importing_modules.is_empty()
                && !boundary.concept_imported_modules.is_empty()
        })
        .collect();

    let mismatch = top.gravity - home_gravity;
    let home_behavior_share = behavior_shares
        .iter()
        .find(|row| row.package == home)
        .map_or(0.0, |row| row.share);
    let foreign_behavior_share = 1.0 - home_behavior_share;
    let foreign_behaviors: usize = governing
        .iter()
        .filter(|row| row.package != home)
        .map(|row| row.count)
        .sum();
    let consumption_heavy = facts.behavior.weak > facts.behavior.strong;

    let Some(detected) = detect_signal(&SignalContext {
        facts,
        policy: m_policy,
        centers: &centers,
        top: &top,
        home,
        mismatch,
        behavior_shares: &behavior_shares,
        dependency_shares: &dependency_shares,
        crossings: &crossings,
        foreign_behavior_share,
        foreign_behaviors,
        consumption_heavy,
    }) else {
        if home_behavior_share < min_share {
            return MiscenteringAssessment {
                finding: None,
                outcome: MiscenteringOutcome::Unclear,
            };
        }
        let consumption_led = centers.iter().any(|center| {
            center.target != home
                && (points_at(&facts.reference_shares, &center.target, min_share)
                    || points_at(&dependency_shares, &center.target, min_share))
        });
        return MiscenteringAssessment {
            finding: None,
            outcome: if consumption_led {
                MiscenteringOutcome::UsageOnly
            } else {
                MiscenteringOutcome::Aligned
            },
        };
    };

    let SignalDetection {
        signal,
        supporting,
        magnitude,
    } = detected;

    let mut families_with_data: Vec<MiscenteringEvidenceKind> = gravity_families
        .iter()
        .copied()
        .map(MiscenteringEvidenceKind::from)
        .collect();
    if !dependency_shares.is_empty() {
        families_with_data.push(MiscenteringEvidenceKind::DependencyGravity);
    }
    if !facts.boundaries.is_empty() {
        families_with_data.push(MiscenteringEvidenceKind::BoundaryCrossing);
    }
    if evolution_center.is_some() {
        families_with_data.push(MiscenteringEvidenceKind::Ownership);
    }
    families_with_data.push(MiscenteringEvidenceKind::ConceptDistribution);

    let evidence_confidence =
        (supporting.len() as f64 / families_with_data.len() as f64) * (0.5 + 0.5 * magnitude);

    let evidence = build_evidence(
        facts,
        &governing,
        governing_total,
        &dependency_shares,
        &supporting,
        home,
    );
    let cautions = build_cautions(
        facts,
        &centers,
        home,
        &anchored,
        contract,
        foreign_adapters,
        consumption_heavy,
        m_policy,
    );
    let summary = format_summary(
        signal,
        &facts.concept.name,
        home,
        home_gravity,
        &top,
        &supporting,
        foreign_behavior_share,
        &governing,
        &centers,
        m_policy,
    );

    let home_anchored = anchored.contains(home);
    MiscenteringAssessment {
        finding: Some(MiscenteredConceptFinding {
            anchored: home_anchored,
            cautions,
            concept: facts.concept.clone(),
            declared_home: DeclaredHome {
                anchored: home_anchored,
                anchor_reason: facts.intent.anchor_reason.clone(),
                module: facts.seed.module.clone(),
                package: home.to_string(),
            },
            evidence,
            evidence_confidence,
            gravity_families,
            id: facts.concept.id.clone(),
            mismatch,
            observed_centers: centers,
            signal,
            summary,
            supporting_families: supporting,
            weights,
        }),
        outcome: MiscenteringOutcome::Finding,
    }
}

#[must_use]
pub fn find_miscentered_concepts(
    target: &str,
    facts: &[RecenteringFacts],
    anchors: &[OwnershipAnchor],
    policy: &ConceptRecenteringPolicy,
) -> MiscenteredConceptReport {
    let mut outcomes = MiscenteringOutcomeCounts::default();
    let mut by_signal = MiscenteringSignalCounts::default();
    let mut findings: Vec<MiscenteredConceptFinding> = Vec::new();
    let mut assessed: Vec<MiscenteringAssessedConcept> = Vec::with_capacity(facts.len());

    for item in facts {
        let assessment = assess_miscentering(item, anchors, policy);
        outcomes.increment(assessment.outcome);
        assessed.push(MiscenteringAssessedConcept {
            concept: item.concept.clone(),
            outcome: assessment.outcome,
        });
        if let Some(finding) = assessment.finding {
            by_signal.increment(finding.signal);
            findings.push(finding);
        }
    }

    findings.sort_by(|a, b| {
        b.evidence_confidence
            .total_cmp(&a.evidence_confidence)
            .then_with(|| b.mismatch.total_cmp(&a.mismatch))
            .then_with(|| js_locale_compare(&a.concept.name, &b.concept.name))
    });

    let anchored_count = findings.iter().filter(|item| item.anchored).count();
    MiscenteredConceptReport {
        assessed,
        summary: MiscenteredConceptSummary {
            anchored: anchored_count,
            by_signal,
            evaluated: facts.len(),
            findings: findings.len(),
            outcomes,
        },
        findings,
        target: target.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::concepts::recentering::candidates::{
        BehaviorEvidenceKindCounts, RecenteringBehaviorPackageRow,
    };

    #[test]
    fn detects_external_gravity_with_weighted_gravity_and_confidence() {
        let policy = ConceptRecenteringPolicy::default();
        let facts = super::super::candidates::tests::base_facts("@acme/core", "@acme/foreign");
        let assessment = assess_miscentering(&facts, &[], &policy);

        assert_eq!(assessment.outcome, MiscenteringOutcome::Finding);
        let finding = assessment.finding.expect("expected finding");
        assert_eq!(finding.signal, MiscenteringSignal::ExternalGravity);

        assert!((finding.observed_centers[0].gravity - 0.92).abs() < 1e-9);
        assert!((finding.mismatch - 0.84).abs() < 1e-9);
        assert!(finding.evidence_confidence > 0.7);
    }

    #[test]
    fn detects_boundary_drift_and_split_gravity() {
        let policy = ConceptRecenteringPolicy::default();

        let mut drift = super::super::candidates::tests::base_facts("@acme/core", "@acme/foreign");
        drift.representation_shares = vec![
            PackageShareEntry {
                package: "@acme/core".to_string(),
                share: 0.8,
            },
            PackageShareEntry {
                package: "@acme/foreign".to_string(),
                share: 0.2,
            },
        ];
        drift.reference_shares = vec![
            PackageShareEntry {
                package: "@acme/core".to_string(),
                share: 0.8,
            },
            PackageShareEntry {
                package: "@acme/foreign".to_string(),
                share: 0.2,
            },
        ];
        drift.behavior.by_package = vec![
            RecenteringBehaviorPackageRow {
                by_kind: BehaviorEvidenceKindCounts {
                    return_count: 3,
                    ..Default::default()
                },
                package: "@acme/foreign".to_string(),
                strong: 3,
                weak: 0,
            },
            RecenteringBehaviorPackageRow {
                by_kind: BehaviorEvidenceKindCounts {
                    return_count: 1,
                    ..Default::default()
                },
                package: "@acme/core".to_string(),
                strong: 1,
                weak: 0,
            },
        ];
        drift.behavior.strong = 4;
        drift.behavior.weak = 0;
        drift.behavior.source = 4;

        let drift_res = assess_miscentering(&drift, &[], &policy);
        assert_eq!(drift_res.outcome, MiscenteringOutcome::Finding);
        assert_eq!(
            drift_res.finding.expect("drift finding").signal,
            MiscenteringSignal::BoundaryDrift
        );

        let mut split = super::super::candidates::tests::base_facts("@acme/core", "@acme/a");
        split.boundaries.clear();
        split.seed_import_sites.clear();
        split.behavior.by_package = vec![
            RecenteringBehaviorPackageRow {
                by_kind: BehaviorEvidenceKindCounts {
                    return_count: 2,
                    ..Default::default()
                },
                package: "@acme/a".to_string(),
                strong: 2,
                weak: 0,
            },
            RecenteringBehaviorPackageRow {
                by_kind: BehaviorEvidenceKindCounts {
                    return_count: 2,
                    ..Default::default()
                },
                package: "@acme/b".to_string(),
                strong: 2,
                weak: 0,
            },
            RecenteringBehaviorPackageRow {
                by_kind: BehaviorEvidenceKindCounts {
                    return_count: 2,
                    ..Default::default()
                },
                package: "@acme/core".to_string(),
                strong: 2,
                weak: 0,
            },
        ];
        split.behavior.strong = 6;
        split.behavior.weak = 0;
        split.behavior.source = 6;
        let thirds = vec![
            PackageShareEntry {
                package: "@acme/a".to_string(),
                share: 1.0 / 3.0,
            },
            PackageShareEntry {
                package: "@acme/b".to_string(),
                share: 1.0 / 3.0,
            },
            PackageShareEntry {
                package: "@acme/core".to_string(),
                share: 1.0 / 3.0,
            },
        ];
        split.representation_shares = thirds.clone();
        split.reference_shares = thirds;
        let split_res = assess_miscentering(&split, &[], &policy);
        assert_eq!(split_res.outcome, MiscenteringOutcome::Finding);
        assert_eq!(
            split_res.finding.expect("split finding").signal,
            MiscenteringSignal::SplitGravity
        );
    }

    #[test]
    fn tie_breaks_centers_and_findings_using_js_locale_compare() {
        let policy = ConceptRecenteringPolicy::default();

        let mut tied_centers =
            super::super::candidates::tests::base_facts("@acme/core", "@acme/a-b");
        tied_centers.boundaries.clear();
        tied_centers.seed_import_sites.clear();
        tied_centers.behavior.by_package = vec![
            RecenteringBehaviorPackageRow {
                by_kind: BehaviorEvidenceKindCounts {
                    return_count: 3,
                    ..Default::default()
                },
                package: "@acme/a-b".to_string(),
                strong: 3,
                weak: 0,
            },
            RecenteringBehaviorPackageRow {
                by_kind: BehaviorEvidenceKindCounts {
                    return_count: 3,
                    ..Default::default()
                },
                package: "@acme/a_b".to_string(),
                strong: 3,
                weak: 0,
            },
        ];
        tied_centers.behavior.strong = 6;
        tied_centers.behavior.weak = 0;
        tied_centers.behavior.source = 6;
        let halves = vec![
            PackageShareEntry {
                package: "@acme/a-b".to_string(),
                share: 0.5,
            },
            PackageShareEntry {
                package: "@acme/a_b".to_string(),
                share: 0.5,
            },
        ];
        tied_centers.representation_shares = halves.clone();
        tied_centers.reference_shares = halves;

        let assessed = assess_miscentering(&tied_centers, &[], &policy);
        let finding = assessed.finding.expect("expected finding");
        assert_eq!(finding.observed_centers[0].target, "@acme/a_b");
        assert_eq!(finding.observed_centers[1].target, "@acme/a-b");
        assert!(finding.summary.contains("@acme/a_b"));

        let mut order = super::super::candidates::tests::base_facts("@acme/core", "@acme/foreign");
        order.concept.id = "c#Order".to_string();
        order.concept.name = "Order".to_string();

        let mut account =
            super::super::candidates::tests::base_facts("@acme/core", "@acme/foreign");
        account.concept.id = "c#account".to_string();
        account.concept.name = "account".to_string();

        let report = find_miscentered_concepts("@acme/core", &[order, account], &[], &policy);
        assert_eq!(report.findings.len(), 2);
        assert_eq!(report.findings[0].concept.name, "account");
        assert_eq!(report.findings[1].concept.name, "Order");
    }
}
