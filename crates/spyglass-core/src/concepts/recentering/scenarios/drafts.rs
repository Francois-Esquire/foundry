use crate::concepts::recentering::candidates::ConceptRecenteringPolicy;
use crate::concepts::recentering::miscentering::{MiscenteringSignal, ObservedCenter};
use crate::concepts::recentering::percent;
use crate::ordering::sorted_unique;

use super::placement::with_responsibilities;
use super::types::{
    RecenteringScenarioEvidence, RecenteringScenarioEvidenceKind, RecenteringScenarioKind,
    ScenarioAnchorInfo, ScenarioBehaviorPackage, ScenarioCandidateCenter, ScenarioCaution,
    ScenarioCautionKind, ScenarioConstraint, ScenarioEvidenceDetail, ScenarioEvidenceDirection,
    ScenarioFacts, ScenarioPlacement, ScenarioResponsibility,
};

pub(super) struct Draft {
    pub(super) blocked: bool,
    pub(super) cautions: Vec<ScenarioCaution>,
    pub(super) constraints: Vec<ScenarioConstraint>,
    pub(super) destination: String,
    pub(super) kind: RecenteringScenarioKind,
    pub(super) proposed: ScenarioPlacement,
    pub(super) rationale: Vec<RecenteringScenarioEvidence>,
}

pub(super) struct GeneratorContext<'a> {
    pub(super) facts: &'a ScenarioFacts,
    pub(super) centers: &'a [ScenarioCandidateCenter],
    pub(super) current: &'a ScenarioPlacement,
    pub(super) foreign_behavior: Vec<&'a ScenarioBehaviorPackage>,
}

impl<'a> GeneratorContext<'a> {
    pub(super) fn anchor_of(&self, pkg: &str) -> Option<&'a ScenarioAnchorInfo> {
        self.facts.anchors.iter().find(|a| a.package == pkg)
    }

    pub(super) fn center_of(&self, pkg: &str) -> Option<&'a ScenarioCandidateCenter> {
        self.centers.iter().find(|c| c.package == pkg)
    }

    pub(super) fn behavior_of(&self, pkg: &str) -> Option<&'a ScenarioBehaviorPackage> {
        self.facts.behavior.iter().find(|r| r.package == pkg)
    }

    pub(super) fn evidence(
        kind: RecenteringScenarioEvidenceKind,
        supports: ScenarioEvidenceDirection,
        detail: ScenarioEvidenceDetail,
        pkg: Option<&str>,
    ) -> RecenteringScenarioEvidence {
        RecenteringScenarioEvidence {
            detail,
            kind,
            package: pkg.map(str::to_string),
            supports,
        }
    }

    fn anchor_constraint(&self, pkg: &str) -> Option<ScenarioConstraint> {
        self.anchor_of(pkg)
            .map(|anchor| ScenarioConstraint::Anchor {
                package: pkg.to_string(),
                reason: anchor
                    .reason
                    .clone()
                    .unwrap_or_else(|| "anchored package".to_string()),
            })
    }

    fn conformance(&self) -> Vec<ScenarioConstraint> {
        if self.facts.unobserved_conformance {
            vec![ScenarioConstraint::StructuralConformanceUnknown {
                concept: self.facts.finding.concept.name.clone(),
            }]
        } else {
            Vec::new()
        }
    }

    fn boundary_constraint(&self) -> Vec<ScenarioConstraint> {
        if self.facts.boundaries.is_empty() {
            Vec::new()
        } else {
            vec![ScenarioConstraint::RepresentationBoundary {
                concepts: self
                    .facts
                    .boundaries
                    .iter()
                    .map(|b| b.concept.name.clone())
                    .collect(),
            }]
        }
    }

    fn shared_cautions(&self, destination: Option<&str>) -> Vec<ScenarioCaution> {
        let mut cautions = Vec::new();
        if self.facts.unobserved_conformance {
            cautions.push(ScenarioCaution {
                detail: format!(
                    "no `implements` names {}; foreign functions returning it may be adapter factories",
                    self.facts.finding.concept.name
                ),
                kind: ScenarioCautionKind::UnobservedConformance,
            });
        }
        if self.facts.consumption_heavy {
            cautions.push(ScenarioCaution {
                detail: "more behavior accepts or constructs the concept than governs it"
                    .to_string(),
                kind: ScenarioCautionKind::ConsumptionHeavy,
            });
        }
        if let Some(dest) = destination
            && dest != self.facts.home
        {
            if let Some(row) = self.behavior_of(dest)
                && row.construction > 0
            {
                if row.construction >= row.governing {
                    cautions.push(ScenarioCaution {
                        detail: format!(
                            "{dest} constructs the concept {} time(s) against {} governing behavior(s); it may be wiring rather than a semantic center",
                            row.construction, row.governing
                        ),
                        kind: ScenarioCautionKind::IntegrationCenter,
                    });
                } else {
                    cautions.push(ScenarioCaution {
                        detail: format!(
                            "{dest} also constructs the concept {} time(s); composition-root detection is not available to discount wiring",
                            row.construction
                        ),
                        kind: ScenarioCautionKind::CompositionRootUnknown,
                    });
                }
            }
            if self.anchor_of(dest).is_some() {
                cautions.push(ScenarioCaution {
                    detail: format!(
                        "{dest} is anchored; it cannot be assumed to absorb responsibility"
                    ),
                    kind: ScenarioCautionKind::ObservedCenterAnchored,
                });
            }
        }
        cautions
    }

    fn center_rationale(
        &self,
        pkg: &str,
        supports: ScenarioEvidenceDirection,
    ) -> Vec<RecenteringScenarioEvidence> {
        let mut found = Vec::new();
        let center = self.center_of(pkg);
        let row = self.behavior_of(pkg);
        if pkg == self.facts.home {
            found.push(Self::evidence(
                RecenteringScenarioEvidenceKind::DeclaredHome,
                supports,
                ScenarioEvidenceDetail::Bool(true),
                Some(pkg),
            ));
        }
        if let Some(r) = row
            && r.governing > 0
        {
            found.push(Self::evidence(
                RecenteringScenarioEvidenceKind::GoverningBehaviorCenter,
                supports,
                ScenarioEvidenceDetail::String(format!(
                    "{} of governing behavior",
                    percent(r.governing_share)
                )),
                Some(pkg),
            ));
        }
        if let Some(rep) = center.and_then(|c| c.reasons.representation) {
            found.push(Self::evidence(
                RecenteringScenarioEvidenceKind::RepresentationCenter,
                supports,
                ScenarioEvidenceDetail::String(format!("{} of representations", percent(rep))),
                Some(pkg),
            ));
        }
        if let Some(impl_count) = center.and_then(|c| c.reasons.implementation) {
            found.push(Self::evidence(
                RecenteringScenarioEvidenceKind::ImplementationCenter,
                supports,
                ScenarioEvidenceDetail::String(format!("{impl_count} implementation(s)")),
                Some(pkg),
            ));
        }
        if center.and_then(|c| c.reasons.supporting_families).is_some() {
            let families = self
                .facts
                .supporting_families
                .iter()
                .find(|item| item.package == pkg)
                .map(|item| item.families.join(", "))
                .unwrap_or_default();
            found.push(Self::evidence(
                RecenteringScenarioEvidenceKind::SupportingFamilyCenter,
                supports,
                ScenarioEvidenceDetail::String(families),
                Some(pkg),
            ));
        }
        if center.and_then(|c| c.reasons.evolution) == Some(true) {
            found.push(Self::evidence(
                RecenteringScenarioEvidenceKind::BoundaryContext,
                supports,
                ScenarioEvidenceDetail::String("evolution center".to_string()),
                Some(pkg),
            ));
        }
        found
    }

    pub(super) fn push_rehome_semantic_center(
        &self,
        top: Option<&ObservedCenter>,
        semantic_rehome_allowed: bool,
        home_representation: f64,
        home_behavior_share: f64,
        drafts: &mut Vec<Draft>,
    ) {
        let Some(top) = top else {
            return;
        };
        let top_center = self.center_of(&top.target);
        if !semantic_rehome_allowed || top_center.and_then(|c| c.reasons.behavior).is_none() {
            return;
        }
        let destination = top.target.as_str();
        let home = self.facts.home.as_str();
        let mut constraints = Vec::new();
        let home_block = self.anchor_constraint(home);
        let blocked = home_block.is_some();
        if let Some(c) = home_block {
            constraints.push(c);
        }
        if let Some(c) = self.anchor_constraint(destination) {
            constraints.push(c);
        }
        if self.facts.public_contract {
            constraints.push(ScenarioConstraint::PublicContract {
                package: home.to_string(),
            });
        }
        constraints.extend(self.conformance());
        constraints.extend(self.boundary_constraint());

        let rationale: Vec<RecenteringScenarioEvidence> = self
            .center_rationale(destination, ScenarioEvidenceDirection::Rehome)
            .into_iter()
            .filter(|item| item.kind != RecenteringScenarioEvidenceKind::SupportingFamilyCenter)
            .collect();
        let mut cautions = self.shared_cautions(Some(destination));
        if home_representation > 0.0 {
            cautions.push(ScenarioCaution {
                detail: format!(
                    "{home} still holds {} of representations",
                    percent(home_representation)
                ),
                kind: ScenarioCautionKind::CounterEvidence,
            });
        }
        if home_behavior_share > 0.0 {
            cautions.push(ScenarioCaution {
                detail: format!(
                    "{home} still holds {} of governing behavior",
                    percent(home_behavior_share)
                ),
                kind: ScenarioCautionKind::CounterEvidence,
            });
        }
        drafts.push(Draft {
            blocked,
            cautions,
            constraints,
            destination: destination.to_string(),
            kind: RecenteringScenarioKind::RehomeSemanticCenter,
            proposed: with_responsibilities(
                self.current,
                destination,
                &[(
                    ScenarioResponsibility::SemanticContract,
                    vec![destination.to_string()],
                )],
            ),
            rationale,
        });
    }

    pub(super) fn push_rehome_behavior(
        &self,
        top: Option<&ObservedCenter>,
        drafts: &mut Vec<Draft>,
    ) {
        if self.facts.finding.signal != MiscenteringSignal::ExternalGravity {
            return;
        }
        let Some(top) = top else {
            return;
        };
        let home = self.facts.home.as_str();
        let mut constraints = Vec::new();
        if let Some(outbound) = self.anchor_constraint(&top.target) {
            constraints.push(outbound);
        }
        constraints.extend(self.conformance());
        constraints.extend(self.boundary_constraint());

        let mut rationale = self.center_rationale(home, ScenarioEvidenceDirection::Rehome);
        if let Some(home_anchor) = self.anchor_of(home) {
            rationale.push(Self::evidence(
                RecenteringScenarioEvidenceKind::Anchor,
                ScenarioEvidenceDirection::Rehome,
                ScenarioEvidenceDetail::String(
                    home_anchor
                        .reason
                        .clone()
                        .unwrap_or_else(|| "anchored package".to_string()),
                ),
                Some(home),
            ));
        }
        if self.facts.public_contract {
            rationale.push(Self::evidence(
                RecenteringScenarioEvidenceKind::PublicContract,
                ScenarioEvidenceDirection::Rehome,
                ScenarioEvidenceDetail::String("package-public and consumed outside".to_string()),
                Some(home),
            ));
        }
        let mut cautions = self.shared_cautions(None);
        let top_share = self
            .behavior_of(&top.target)
            .map_or(0.0, |r| r.governing_share);
        cautions.push(ScenarioCaution {
            detail: format!(
                "{} holds {} of governing behavior",
                top.target,
                percent(top_share)
            ),
            kind: ScenarioCautionKind::CounterEvidence,
        });
        drafts.push(Draft {
            blocked: false,
            cautions,
            constraints,
            destination: home.to_string(),
            kind: RecenteringScenarioKind::RehomeBehavior,
            proposed: with_responsibilities(
                self.current,
                home,
                &[(
                    ScenarioResponsibility::DomainBehavior,
                    vec![home.to_string()],
                )],
            ),
            rationale,
        });
    }

    pub(super) fn push_consolidate_behavior(
        &self,
        policy: &ConceptRecenteringPolicy,
        drafts: &mut Vec<Draft>,
    ) {
        let home = self.facts.home.as_str();
        let targets: Vec<String> = match self.facts.finding.signal {
            MiscenteringSignal::BoundaryDrift => vec![home.to_string()],
            MiscenteringSignal::SplitGravity => self
                .facts
                .behavior
                .iter()
                .filter(|row| row.governing_share >= policy.scenarios.min_observed_center_share)
                .map(|row| row.package.clone())
                .collect(),
            MiscenteringSignal::ExternalGravity => Vec::new(),
        };

        for destination in targets {
            let mut constraints = Vec::new();
            for row in &self.facts.behavior {
                if row.package == destination || row.governing == 0 {
                    continue;
                }
                if let Some(vacated) = self.anchor_constraint(&row.package) {
                    constraints.push(vacated);
                }
            }
            if destination != home
                && let Some(inbound) = self.anchor_constraint(&destination)
            {
                constraints.push(inbound);
            }
            constraints.extend(self.conformance());
            let touches_converter = self.facts.boundaries.iter().any(|boundary| {
                boundary.converter_packages.iter().any(|pkg| {
                    pkg != &destination && self.behavior_of(pkg).is_some_and(|r| r.governing > 0)
                })
            });
            if touches_converter {
                constraints.extend(self.boundary_constraint());
            }
            let rationale =
                self.center_rationale(&destination, ScenarioEvidenceDirection::Consolidate);
            let mut cautions = self.shared_cautions(Some(&destination));

            let mut others: Vec<&ScenarioBehaviorPackage> = self
                .foreign_behavior
                .iter()
                .copied()
                .chain(self.facts.behavior.iter().filter(|row| row.package == home))
                .filter(|row| row.package != destination && row.governing > 0)
                .collect();
            others.sort_by(|a, b| b.governing_share.total_cmp(&a.governing_share));
            if let Some(strongest_other) = others.first() {
                cautions.push(ScenarioCaution {
                    detail: format!(
                        "{} holds {} of governing behavior",
                        strongest_other.package,
                        percent(strongest_other.governing_share)
                    ),
                    kind: ScenarioCautionKind::CounterEvidence,
                });
            }

            drafts.push(Draft {
                blocked: false,
                cautions,
                constraints,
                destination: destination.clone(),
                kind: RecenteringScenarioKind::ConsolidateBehavior,
                proposed: with_responsibilities(
                    self.current,
                    home,
                    &[(ScenarioResponsibility::DomainBehavior, vec![destination])],
                ),
                rationale,
            });
        }
    }

    pub(super) fn push_formalize_representation_boundary(&self, drafts: &mut Vec<Draft>) {
        if self.facts.boundaries.is_empty() {
            return;
        }
        let home = self.facts.home.as_str();
        let converter_packages = sorted_unique(
            self.facts
                .boundaries
                .iter()
                .flat_map(|b| b.converter_packages.iter().cloned()),
        );
        if converter_packages.is_empty() {
            return;
        }
        let mut rationale = vec![Self::evidence(
            RecenteringScenarioEvidenceKind::DeclaredHome,
            ScenarioEvidenceDirection::Split,
            ScenarioEvidenceDetail::Bool(true),
            Some(home),
        )];
        for boundary in &self.facts.boundaries {
            rationale.push(Self::evidence(
                RecenteringScenarioEvidenceKind::ConversionBoundary,
                ScenarioEvidenceDirection::Split,
                ScenarioEvidenceDetail::String(format!(
                    "{} converts in {}",
                    boundary.concept.name,
                    boundary.converter_packages.join(", ")
                )),
                Some(&boundary.package),
            ));
            rationale.push(Self::evidence(
                RecenteringScenarioEvidenceKind::RepresentationCenter,
                ScenarioEvidenceDirection::Split,
                ScenarioEvidenceDetail::String(format!("{} declared here", boundary.concept.name)),
                Some(&boundary.package),
            ));
        }
        let mut constraints = Vec::new();
        for row in &self.facts.behavior {
            if row.conversions == 0 || converter_packages.contains(&row.package) {
                continue;
            }
            if let Some(vacated) = self.anchor_constraint(&row.package) {
                constraints.push(vacated);
            }
        }
        let persistence: Vec<String> = self
            .facts
            .boundaries
            .iter()
            .filter(|b| b.persistence_like)
            .map(|b| b.package.clone())
            .collect();
        let destination = converter_packages.join("+");
        drafts.push(Draft {
            blocked: false,
            cautions: self.shared_cautions(None),
            constraints,
            destination,
            kind: RecenteringScenarioKind::FormalizeRepresentationBoundary,
            proposed: with_responsibilities(
                self.current,
                home,
                &[
                    (ScenarioResponsibility::Conversion, converter_packages),
                    (ScenarioResponsibility::Persistence, persistence),
                ],
            ),
            rationale,
        });
    }

    pub(super) fn push_split_responsibility(&self, drafts: &mut Vec<Draft>) {
        let home = self.facts.home.as_str();
        let foreign_centers: Vec<&ScenarioCandidateCenter> = self
            .centers
            .iter()
            .filter(|center| {
                center.package != home
                    && (center.reasons.implementation.is_some()
                        || center.reasons.conversion.is_some())
            })
            .collect();
        if foreign_centers.is_empty() {
            return;
        }
        let behavior_beyond_conversion = sorted_unique(
            self.facts
                .behavior
                .iter()
                .filter(|row| {
                    row.governing > 0 && (row.package == home || row.governing > row.conversions)
                })
                .map(|row| row.package.clone()),
        );
        let implementation = sorted_unique(
            self.facts.implementation_centers.iter().cloned().chain(
                self.centers
                    .iter()
                    .filter(|c| c.reasons.implementation.is_some())
                    .map(|c| c.package.clone()),
            ),
        );
        let conversion = sorted_unique(
            self.centers
                .iter()
                .filter(|c| c.reasons.conversion.is_some())
                .map(|c| c.package.clone()),
        );
        let mut rationale = vec![Self::evidence(
            RecenteringScenarioEvidenceKind::DeclaredHome,
            ScenarioEvidenceDirection::Split,
            ScenarioEvidenceDetail::Bool(true),
            Some(home),
        )];
        for center in &foreign_centers {
            if let Some(impl_count) = center.reasons.implementation {
                rationale.push(Self::evidence(
                    RecenteringScenarioEvidenceKind::ImplementationCenter,
                    ScenarioEvidenceDirection::Split,
                    ScenarioEvidenceDetail::String(format!("{impl_count} implementation(s)")),
                    Some(&center.package),
                ));
            }
            if let Some(conv_count) = center.reasons.conversion {
                rationale.push(Self::evidence(
                    RecenteringScenarioEvidenceKind::ConversionBoundary,
                    ScenarioEvidenceDirection::Split,
                    ScenarioEvidenceDetail::String(format!("{conv_count} converter(s)")),
                    Some(&center.package),
                ));
            }
        }
        let destination = foreign_centers
            .iter()
            .map(|c| c.package.as_str())
            .collect::<Vec<_>>()
            .join("+");
        drafts.push(Draft {
            blocked: false,
            cautions: self.shared_cautions(None),
            constraints: self.conformance(),
            destination,
            kind: RecenteringScenarioKind::SplitResponsibility,
            proposed: with_responsibilities(
                self.current,
                home,
                &[
                    (ScenarioResponsibility::Conversion, conversion),
                    (
                        ScenarioResponsibility::DomainBehavior,
                        behavior_beyond_conversion,
                    ),
                    (ScenarioResponsibility::Implementation, implementation),
                ],
            ),
            rationale,
        });
    }
}
