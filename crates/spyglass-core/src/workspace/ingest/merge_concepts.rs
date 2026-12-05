use rustc_hash::FxHashMap;

use crate::concepts::locality::ConceptBehavioralLocality;
use crate::concepts::overlap::{
    ConceptAssignability, ConceptIdentity, ConceptOverlapCandidate, ConceptPropertyOverlap,
};
use crate::concepts::ownership::{ConceptOwnershipAnalysis, ConceptOwnershipTensionKind};
use crate::concepts::recentering::RecenteringStatus;
use crate::ordering::sorted_unique;
use crate::surface::report::SurfaceReport;
use crate::workspace::pair_id;

use super::ledger::{Ledger, Tables, reconcile_verified_pair, to_json_val};
use super::merge_package::mention_package;
use super::types::{
    WorkspaceConcept, WorkspaceConceptAnalysis, WorkspaceConceptBehaviorPackage,
    WorkspaceConceptDistribution, WorkspaceConceptEvolution, WorkspaceConceptLocality,
    WorkspaceConceptObservation, WorkspaceConceptObservationRole, WorkspaceConceptOverlap,
    WorkspaceConceptOwnership, WorkspaceConceptPackageRepresentations,
    WorkspaceConceptParticipation, WorkspaceConceptRecentering, WorkspaceConceptRepresentations,
    WorkspaceConflictObservation, WorkspaceConflictResolution, WorkspaceEntityKind,
    WorkspaceProvenance,
};

fn flip_assignability(assign: ConceptAssignability) -> ConceptAssignability {
    match assign {
        ConceptAssignability::LeftToRight => ConceptAssignability::RightToLeft,
        ConceptAssignability::RightToLeft => ConceptAssignability::LeftToRight,
        other => other,
    }
}

fn normalize_structure(
    structure: &ConceptPropertyOverlap,
    reversed: bool,
) -> ConceptPropertyOverlap {
    ConceptPropertyOverlap {
        base_shared: sorted_unique(structure.base_shared.iter().cloned()),
        compatible_shared: sorted_unique(structure.compatible_shared.iter().cloned()),
        jaccard: structure.jaccard,
        left_only: sorted_unique(
            if reversed {
                &structure.right_only
            } else {
                &structure.left_only
            }
            .iter()
            .cloned(),
        ),
        right_only: sorted_unique(
            if reversed {
                &structure.left_only
            } else {
                &structure.right_only
            }
            .iter()
            .cloned(),
        ),
        shared: sorted_unique(structure.shared.iter().cloned()),
        shared_over_left: if reversed {
            structure.shared_over_right
        } else {
            structure.shared_over_left
        },
        shared_over_right: if reversed {
            structure.shared_over_left
        } else {
            structure.shared_over_right
        },
    }
}

fn orient_overlap(candidate: &ConceptOverlapCandidate) -> (String, WorkspaceConceptOverlap) {
    let reversed = candidate.left.id > candidate.right.id;
    let mut left = if reversed {
        candidate.right.clone()
    } else {
        candidate.left.clone()
    };
    let mut right = if reversed {
        candidate.left.clone()
    } else {
        candidate.right.clone()
    };
    left.in_target = false;
    right.in_target = false;

    let assignability = candidate
        .assignability
        .map(|a| if reversed { flip_assignability(a) } else { a });
    let structure = candidate
        .structure
        .as_ref()
        .map(|s| normalize_structure(s, reversed));

    let mut conversions = candidate.conversions.clone();
    conversions.sort_by(|a, b| {
        a.from
            .cmp(&b.from)
            .then_with(|| a.to.cmp(&b.to))
            .then_with(|| a.file.cmp(&b.file))
            .then_with(|| a.function.cmp(&b.function))
    });

    let id = pair_id(&left.id, &right.id);
    let overlap = WorkspaceConceptOverlap {
        assignability,
        bidirectional_conversion: candidate.bidirectional_conversion,
        conversions,
        cross_package: candidate.cross_package,
        dimensions: candidate.dimensions.clone(),
        id: id.clone(),
        left,
        name: candidate.name.clone(),
        provenance: WorkspaceProvenance::default(),
        right,
        shapes: candidate.shapes.clone(),
        structure,
        verified: false,
    };
    (id, overlap)
}

fn concept_stub(
    identity: &ConceptIdentity,
    source: &str,
    role: WorkspaceConceptObservationRole,
) -> WorkspaceConcept {
    WorkspaceConcept {
        analysis: match role {
            WorkspaceConceptObservationRole::Seed => WorkspaceConceptAnalysis::SeedReport,
            WorkspaceConceptObservationRole::OverlapPartner => {
                WorkspaceConceptAnalysis::ForeignOnly
            }
        },
        distribution: None,
        evolution: None,
        file: identity.file.clone(),
        id: identity.id.clone(),
        kind: identity.kind,
        locality: None,
        name: identity.name.clone(),
        observations: vec![WorkspaceConceptObservation {
            role,
            source: source.to_owned(),
        }],
        overlaps: Vec::new(),
        ownership: None,
        package: identity.package.clone(),
        provenance: WorkspaceProvenance::default(),
        recentering: None,
        relationships: None,
        representations: None,
    }
}

fn merge_concept_observation(existing: &mut WorkspaceConcept, mut incoming: WorkspaceConcept) {
    if existing.analysis == WorkspaceConceptAnalysis::SeedReport {
        existing.observations.extend(incoming.observations);
    } else {
        let mut observations = std::mem::take(&mut existing.observations);
        observations.extend(incoming.observations);
        incoming.observations = observations;
        *existing = incoming;
    }
}

fn merge_concept_families(
    t: &mut Tables,
    ledger: &mut Ledger,
    report: &SurfaceReport,
    self_pkg: &str,
) {
    let ownership: FxHashMap<&str, &ConceptOwnershipAnalysis> = report
        .concept_ownership
        .concepts
        .iter()
        .map(|c| (c.concept.id.as_str(), c))
        .collect();
    let locality: FxHashMap<&str, &ConceptBehavioralLocality> = report
        .concept_behavioral_locality
        .concepts
        .iter()
        .map(|c| (c.concept.id.as_str(), c))
        .collect();
    let recentering_status: FxHashMap<&str, RecenteringStatus> = report
        .recentering_candidates
        .candidates
        .iter()
        .map(|c| (c.subject.concept.id.as_str(), c.status))
        .collect();
    let recentering_findings: FxHashMap<&str, &str> = report
        .recentering_candidates
        .miscentered
        .findings
        .iter()
        .map(|f| (f.concept.id.as_str(), f.id.as_str()))
        .collect();

    for family in &report.concept_inventory.families {
        let seed = &family.seed;
        let identity = ConceptIdentity {
            file: seed.declaration.file.clone(),
            id: seed.id.clone(),
            in_target: true,
            kind: seed.kind,
            name: seed.name.clone(),
            package: seed.declaration.package.clone(),
        };
        mention_package(t, ledger, self_pkg, &identity.package);
        let mut value = concept_stub(&identity, self_pkg, WorkspaceConceptObservationRole::Seed);
        value.relationships = Some(family.relationships);

        if let Some(analysis) = &family.distribution_analysis {
            let mut by_package: Vec<WorkspaceConceptPackageRepresentations> = analysis
                .representations
                .packages
                .iter()
                .map(|p| WorkspaceConceptPackageRepresentations {
                    package: p.package.clone(),
                    representations: p.representations,
                })
                .collect();
            by_package.sort_by(|a, b| a.package.cmp(&b.package));
            value.representations = Some(WorkspaceConceptRepresentations {
                total: analysis.representations.total,
                by_package,
            });
            value.distribution = Some(WorkspaceConceptDistribution {
                module_count: family.distribution.module_count,
                packages: sorted_unique(family.distribution.packages.iter().cloned()),
                primary_package: analysis.references.primary_package.clone(),
                primary_share: analysis.references.primary_share,
                references: family.distribution.references,
                shapes: analysis.shapes.clone(),
            });
        }

        if let Some(&owned) = ownership.get(seed.id.as_str()) {
            let mut participation: Vec<WorkspaceConceptParticipation> = owned
                .candidates
                .iter()
                .map(|c| WorkspaceConceptParticipation {
                    conversions: c.participation.conversions,
                    implementations: c.participation.implementations,
                    package: c.package.clone(),
                    references: c.participation.references,
                    representations: c.participation.representations,
                })
                .collect();
            participation.sort_by(|a, b| a.package.cmp(&b.package));
            let mut tensions: Vec<ConceptOwnershipTensionKind> =
                owned.tensions.iter().map(|ten| ten.kind).collect();
            tensions.sort();
            tensions.dedup();
            value.ownership = Some(WorkspaceConceptOwnership {
                alignment: owned.alignment,
                center: owned.center.clone(),
                participation,
                tensions,
            });
        }

        let local = locality.get(seed.id.as_str()).copied();
        if let Some(local) = local {
            let mut behavior: Vec<WorkspaceConceptBehaviorPackage> = local
                .behavior
                .by_package
                .iter()
                .map(|p| WorkspaceConceptBehaviorPackage {
                    contract_behaviors: p.contract_behaviors,
                    conversion_behaviors: p.conversion_behaviors,
                    implementation_behaviors: p.implementation_behaviors,
                    package: p.package.clone(),
                    source_behaviors: p.source_behaviors,
                    story_behaviors: p.story_behaviors,
                    test_behaviors: p.test_behaviors,
                })
                .collect();
            behavior.sort_by(|a, b| a.package.cmp(&b.package));
            value.locality = Some(WorkspaceConceptLocality {
                anchored: local.anchored,
                behavior,
                modifiers: local.shape.modifiers.clone(),
                module_count: local.span.module_count,
                package_boundary_count: local.span.package_boundary_count,
                package_count: local.span.package_count,
                primary_package: local.concentration.primary_package.clone(),
                primary_package_share: local.concentration.primary_package_share,
                shape: local.shape.primary,
                source_module_count: local.span.source_module_count,
            });
        }

        let temporal = family
            .distribution_analysis
            .as_ref()
            .and_then(|a| a.temporal.as_ref());
        let hotspots = local.and_then(|l| l.temporal.as_ref().map(|t| &t.hotspots));
        if temporal.is_some() || hotspots.is_some() {
            let couplings = sorted_unique(
                temporal
                    .into_iter()
                    .flat_map(|tmp| tmp.strong_member_couplings.iter())
                    .map(|pair| pair_id(&pair.left.file, &pair.right.file)),
            );
            let hotspot_modules = sorted_unique(
                hotspots
                    .into_iter()
                    .flat_map(|list| list.iter().map(|h| h.module.clone())),
            );
            value.evolution = Some(WorkspaceConceptEvolution {
                couplings,
                hotspot_modules,
            });
        }

        let rec_status = recentering_status.get(seed.id.as_str()).copied();
        let rec_finding = recentering_findings.get(seed.id.as_str()).copied();
        if rec_status.is_some() || rec_finding.is_some() {
            value.recentering = Some(WorkspaceConceptRecentering {
                status: rec_status.unwrap_or(RecenteringStatus::Candidate),
                finding_id: rec_finding.map(str::to_owned),
            });
        }

        let seed_id = seed.id.clone();
        t.concepts.observe(
            ledger,
            seed_id.clone(),
            self_pkg,
            value,
            |ledger, existing, mut incoming, (prev_src, cur_src)| {
                if existing.analysis == WorkspaceConceptAnalysis::SeedReport {
                    ledger.cross_check(
                        WorkspaceEntityKind::Concept,
                        &seed_id,
                        "distribution",
                        vec![
                            WorkspaceConflictObservation {
                                source_package: prev_src.to_owned(),
                                value: to_json_val(&existing.distribution),
                            },
                            WorkspaceConflictObservation {
                                source_package: cur_src.to_owned(),
                                value: to_json_val(&incoming.distribution),
                            },
                        ],
                        WorkspaceConflictResolution::PreferredAuthority,
                    );
                    if incoming.package == cur_src && existing.package != prev_src {
                        let mut observations = std::mem::take(&mut existing.observations);
                        observations.extend(incoming.observations);
                        incoming.observations = observations;
                        *existing = incoming;
                    } else {
                        existing.observations.extend(incoming.observations);
                    }
                } else {
                    merge_concept_observation(existing, incoming);
                }
            },
        );
    }
}

fn merge_overlap_candidates(
    t: &mut Tables,
    ledger: &mut Ledger,
    report: &SurfaceReport,
    self_pkg: &str,
) {
    for candidate in &report.concept_overlap.candidates {
        for side in [&candidate.left, &candidate.right] {
            if side.in_target {
                continue;
            }
            mention_package(t, ledger, self_pkg, &side.package);
            let stub = concept_stub(
                side,
                self_pkg,
                WorkspaceConceptObservationRole::OverlapPartner,
            );
            t.concepts.observe(
                ledger,
                side.id.clone(),
                self_pkg,
                stub,
                |_ledger, existing, incoming, _by| merge_concept_observation(existing, incoming),
            );
        }

        let (id, overlap) = orient_overlap(candidate);
        t.overlaps.observe(
            ledger,
            id.clone(),
            self_pkg,
            overlap,
            |ledger, existing, incoming, by| {
                existing.verified = reconcile_verified_pair(
                    ledger,
                    WorkspaceEntityKind::Overlap,
                    &id,
                    "evidence",
                    WorkspaceConflictResolution::Unresolved,
                    (existing, &incoming),
                    by,
                );
            },
        );
    }
}

pub(super) fn merge_concepts(
    t: &mut Tables,
    ledger: &mut Ledger,
    report: &SurfaceReport,
    self_pkg: &str,
) {
    merge_concept_families(t, ledger, report, self_pkg);
    merge_overlap_candidates(t, ledger, report, self_pkg);
}
