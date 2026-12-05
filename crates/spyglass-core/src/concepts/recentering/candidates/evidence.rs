use super::types::{
    RecenteringBoundaryUse, RecenteringDimension, RecenteringEvidence, RecenteringEvidenceSource,
    RecenteringEvidenceValue, RecenteringFacts, RecenteringTension,
};

pub(super) fn optional_share(part: usize, total: usize) -> Option<f64> {
    if total == 0 {
        None
    } else {
        Some(part as f64 / total as f64)
    }
}

pub(super) struct EvaluatedTension {
    pub(super) dimension: RecenteringDimension,
    pub(super) kind: RecenteringTension,
    pub(super) package: Option<String>,
    pub(super) source: RecenteringEvidenceSource,
    pub(super) strong: bool,
    pub(super) value: RecenteringEvidenceValue,
}

pub(super) fn build_candidate_evidence(
    facts: &RecenteringFacts,
    tensions: &[EvaluatedTension],
    friction: &[&RecenteringBoundaryUse],
    primary: Option<&str>,
    seed: &str,
) -> Vec<RecenteringEvidence> {
    let behavior = &facts.behavior;
    let locality = &facts.locality;
    let mut evidence: Vec<RecenteringEvidence> = vec![RecenteringEvidence {
        dimension: RecenteringDimension::Ownership,
        kind: "alignment".to_string(),
        package: None,
        source: RecenteringEvidenceSource::ConceptOwnership,
        value: RecenteringEvidenceValue::String(facts.alignment.as_str().to_string()),
    }];

    for (kind, pkg) in [
        (
            "representation-center",
            facts.placement.representation_center.as_deref(),
        ),
        ("usage-center", facts.placement.usage_center.as_deref()),
        (
            "evolution-center",
            facts.placement.evolution_center.as_deref(),
        ),
    ] {
        if let Some(pkg) = pkg
            && pkg != seed
        {
            evidence.push(RecenteringEvidence {
                dimension: RecenteringDimension::Ownership,
                kind: kind.to_string(),
                package: Some(pkg.to_string()),
                source: RecenteringEvidenceSource::ConceptOwnership,
                value: RecenteringEvidenceValue::String(pkg.to_string()),
            });
        }
    }

    if !facts.placement.implementation_centers.is_empty() {
        evidence.push(RecenteringEvidence {
            dimension: RecenteringDimension::Implementation,
            kind: "implementation-centers".to_string(),
            package: None,
            source: RecenteringEvidenceSource::ConceptOwnership,
            value: RecenteringEvidenceValue::Strings(
                facts.placement.implementation_centers.clone(),
            ),
        });
    }

    for tension in tensions {
        evidence.push(RecenteringEvidence {
            dimension: tension.dimension,
            kind: tension.kind.as_str().to_string(),
            package: tension.package.clone(),
            source: tension.source,
            value: tension.value.clone(),
        });
    }

    evidence.push(RecenteringEvidence {
        dimension: RecenteringDimension::Behavior,
        kind: "strong-source-behaviors".to_string(),
        package: None,
        source: RecenteringEvidenceSource::ConceptOwnership,
        value: RecenteringEvidenceValue::Int(behavior.strong),
    });
    evidence.push(RecenteringEvidence {
        dimension: RecenteringDimension::Behavior,
        kind: "weak-source-behaviors".to_string(),
        package: None,
        source: RecenteringEvidenceSource::ConceptOwnership,
        value: RecenteringEvidenceValue::Int(behavior.weak),
    });

    if let Some(primary_pkg) = primary {
        evidence.push(RecenteringEvidence {
            dimension: RecenteringDimension::Behavior,
            kind: "primary-strong-package-share".to_string(),
            package: Some(primary_pkg.to_string()),
            source: RecenteringEvidenceSource::ConceptOwnership,
            value: RecenteringEvidenceValue::Float(behavior.primary_strong_share.unwrap_or(0.0)),
        });
    }

    evidence.push(RecenteringEvidence {
        dimension: RecenteringDimension::Locality,
        kind: "shape".to_string(),
        package: None,
        source: RecenteringEvidenceSource::ConceptLocality,
        value: RecenteringEvidenceValue::String(locality.shape.as_str().to_string()),
    });
    evidence.push(RecenteringEvidence {
        dimension: RecenteringDimension::Locality,
        kind: "source-modules".to_string(),
        package: None,
        source: RecenteringEvidenceSource::ConceptLocality,
        value: RecenteringEvidenceValue::Int(locality.source_modules),
    });
    evidence.push(RecenteringEvidence {
        dimension: RecenteringDimension::Locality,
        kind: "source-packages".to_string(),
        package: None,
        source: RecenteringEvidenceSource::ConceptLocality,
        value: RecenteringEvidenceValue::Int(locality.source_packages),
    });

    if let Some(top_two_share) = locality.top_two_module_share {
        evidence.push(RecenteringEvidence {
            dimension: RecenteringDimension::Locality,
            kind: "top-two-module-share".to_string(),
            package: None,
            source: RecenteringEvidenceSource::ConceptLocality,
            value: RecenteringEvidenceValue::Float(top_two_share),
        });
    }
    let disconnected_total = locality.disconnected_package_pairs + locality.disconnected_modules;
    if disconnected_total > 0 {
        evidence.push(RecenteringEvidence {
            dimension: RecenteringDimension::Locality,
            kind: "disconnected".to_string(),
            package: None,
            source: RecenteringEvidenceSource::ConceptLocality,
            value: RecenteringEvidenceValue::Int(disconnected_total),
        });
    }
    if let Some(rep_pkg) = &facts.distribution.representation.package {
        evidence.push(RecenteringEvidence {
            dimension: RecenteringDimension::Representation,
            kind: "primary-representation-share".to_string(),
            package: Some(rep_pkg.clone()),
            source: RecenteringEvidenceSource::ConceptDistribution,
            value: RecenteringEvidenceValue::Float(
                facts.distribution.representation.share.unwrap_or(0.0),
            ),
        });
    }
    evidence.push(RecenteringEvidence {
        dimension: RecenteringDimension::Ownership,
        kind: "reference-halo-modules".to_string(),
        package: None,
        source: RecenteringEvidenceSource::ConceptDistribution,
        value: RecenteringEvidenceValue::Int(facts.halo.modules),
    });
    for boundary in friction {
        let mut modules = boundary.concept_importing_modules.clone();
        modules.extend(boundary.concept_imported_modules.iter().cloned());
        evidence.push(RecenteringEvidence {
            dimension: RecenteringDimension::Boundary,
            kind: "boundary-concept-modules".to_string(),
            package: Some(boundary.foreign_package.clone()),
            source: RecenteringEvidenceSource::BoundaryInteraction,
            value: RecenteringEvidenceValue::Strings(modules),
        });
    }
    if let Some(share_val) = facts.seed_incoming_edge_share {
        evidence.push(RecenteringEvidence {
            dimension: RecenteringDimension::Dependency,
            kind: "seed-module-incoming-edge-share".to_string(),
            package: None,
            source: RecenteringEvidenceSource::Gravity,
            value: RecenteringEvidenceValue::Float(share_val),
        });
    }
    if let Some(history) = &facts.history {
        evidence.push(RecenteringEvidence {
            dimension: RecenteringDimension::Evolution,
            kind: "hotspot-behavior-modules".to_string(),
            package: None,
            source: RecenteringEvidenceSource::Hotspots,
            value: RecenteringEvidenceValue::Int(history.hotspot_modules),
        });
        if !history.cross_package_couplings.is_empty() {
            evidence.push(RecenteringEvidence {
                dimension: RecenteringDimension::Evolution,
                kind: "cross-package-behavior-couplings".to_string(),
                package: None,
                source: RecenteringEvidenceSource::ChangeCoupling,
                value: RecenteringEvidenceValue::Strings(
                    history
                        .cross_package_couplings
                        .iter()
                        .map(|pair| format!("{} \u{2194} {}", pair.left, pair.right))
                        .collect(),
                ),
            });
        }
    }
    if facts.intent.seed_anchored {
        evidence.push(RecenteringEvidence {
            dimension: RecenteringDimension::Intent,
            kind: "seed-package-anchored".to_string(),
            package: Some(seed.to_string()),
            source: RecenteringEvidenceSource::Anchor,
            value: match &facts.intent.anchor_reason {
                Some(reason) => RecenteringEvidenceValue::String(reason.clone()),
                None => RecenteringEvidenceValue::Bool(true),
            },
        });
    }
    for pkg in &facts.intent.anchored_observed_packages {
        evidence.push(RecenteringEvidence {
            dimension: RecenteringDimension::Intent,
            kind: "observed-package-anchored".to_string(),
            package: Some(pkg.clone()),
            source: RecenteringEvidenceSource::Anchor,
            value: RecenteringEvidenceValue::Bool(true),
        });
    }
    for context in &facts.intent.representation_boundaries {
        evidence.push(RecenteringEvidence {
            dimension: RecenteringDimension::Representation,
            kind: "representation-boundary".to_string(),
            package: None,
            source: RecenteringEvidenceSource::ConceptOverlap,
            value: RecenteringEvidenceValue::Strings(context.converter_packages.clone()),
        });
    }
    evidence
}
