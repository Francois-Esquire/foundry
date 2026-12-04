use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::distribution::CouplingContext;
use crate::concepts::inventory::{ConceptEvidenceKind, ConceptFamily};
use crate::concepts::locality::ConceptBehavioralLocality;
use crate::concepts::overlap::{ConceptConversion, ConceptOverlapCandidate, ConceptOverlapShape};
use crate::concepts::ownership::{
    BehaviorMemberKind, BehaviorParticipantRole, ConceptBehaviorParticipant,
    ConceptOwnershipAnalysis, OwnershipCautionKind,
};
use crate::discovery::{FileKind, classify_file};
use crate::ordering::js_locale_compare;
use crate::surface::boundary_interactions::{BoundaryInteraction, BoundaryModuleContribution};

use super::assess::{assess_recentering, sort_recentering_candidates, summarize_candidates};
use super::evidence::optional_share;
use super::policy::ConceptRecenteringPolicy;
use super::types::{
    BehaviorEvidenceKindCounts, ClassifiedParticipant, CurrentArchitecturalPlacement,
    DisconnectedPackagePair, ModuleImportSites, PackageImportSites, PackageShareEntry,
    RecenteringBehaviorEvidenceKind, RecenteringBehaviorModule, RecenteringBehaviorPackageRow,
    RecenteringBehaviorProfile, RecenteringBoundaryUse, RecenteringCandidate,
    RecenteringCandidateInput, RecenteringCandidateSummary, RecenteringFacts,
    RecenteringHistoricalContext, RecenteringIntentContext, RecenteringLocalityContext,
    RecenteringSeedInfo, RecenteringSourceCoupling, RelatedFamily, RelatedFamilyRelation,
    RepresentationBoundaryContext,
};

#[must_use]
pub fn classify_participants(
    family: &ConceptFamily,
    participants: &[ConceptBehaviorParticipant],
    conversions: &[ConceptConversion],
) -> Vec<ClassifiedParticipant> {
    let converters: FxHashSet<(&str, &str)> = conversions
        .iter()
        .map(|item| (item.file.as_str(), item.function.as_str()))
        .collect();
    let mut index: FxHashMap<(&str, &str), Vec<(ConceptEvidenceKind, usize)>> =
        FxHashMap::default();
    for item in &family.evidence {
        let Some(source) = &item.source else {
            continue;
        };
        index
            .entry((item.file.as_str(), source.name.as_str()))
            .or_default()
            .push((item.kind, item.line));
    }

    participants
        .iter()
        .map(|participant| {
            let kind = if participant.role == BehaviorParticipantRole::Implementation {
                RecenteringBehaviorEvidenceKind::Implementation
            } else if converters.contains(&(participant.file.as_str(), participant.symbol.as_str()))
            {
                RecenteringBehaviorEvidenceKind::Conversion
            } else {
                let base = participant
                    .symbol
                    .split('.')
                    .next()
                    .unwrap_or(&participant.symbol);
                let mut has_return = false;
                let mut has_constructs = false;
                if let Some(entries) = index.get(&(participant.file.as_str(), base)) {
                    for &(ev_kind, line) in entries {
                        let in_range = participant
                            .lines
                            .is_none_or(|lines| lines.start <= line && line <= lines.end);
                        if !in_range {
                            continue;
                        }
                        if ev_kind == ConceptEvidenceKind::ReturnType {
                            has_return = true;
                        } else if ev_kind == ConceptEvidenceKind::Constructs {
                            has_constructs = true;
                        }
                    }
                }
                if has_return {
                    RecenteringBehaviorEvidenceKind::Return
                } else if has_constructs {
                    RecenteringBehaviorEvidenceKind::Construction
                } else {
                    RecenteringBehaviorEvidenceKind::ParameterConsumer
                }
            };
            ClassifiedParticipant {
                kind,
                participant: participant.clone(),
            }
        })
        .collect()
}

fn profile_of(classified: &[ClassifiedParticipant]) -> RecenteringBehaviorProfile {
    let mut by_kind = BehaviorEvidenceKindCounts::default();
    let mut packages: FxHashMap<&str, RecenteringBehaviorPackageRow> = FxHashMap::default();
    let mut strong_by_module: FxHashMap<&str, usize> = FxHashMap::default();
    let mut source = 0usize;

    for item in classified {
        if item.participant.kind != FileKind::Source {
            continue;
        }
        source += 1;
        by_kind.increment(item.kind);
        let row = packages
            .entry(item.participant.package.as_str())
            .or_insert_with(|| RecenteringBehaviorPackageRow {
                by_kind: BehaviorEvidenceKindCounts::default(),
                package: item.participant.package.clone(),
                strong: 0,
                weak: 0,
            });
        row.by_kind.increment(item.kind);
        if item.kind.is_strong() {
            row.strong += 1;
            *strong_by_module
                .entry(item.participant.file.as_str())
                .or_insert(0) += 1;
        } else {
            row.weak += 1;
        }
    }

    let mut by_package: Vec<RecenteringBehaviorPackageRow> = packages.into_values().collect();
    by_package.sort_by(|a, b| {
        b.strong
            .cmp(&a.strong)
            .then_with(|| js_locale_compare(&a.package, &b.package))
    });

    let strong: usize = by_package.iter().map(|row| row.strong).sum();
    let mut module_counts: Vec<usize> = strong_by_module.values().copied().collect();
    module_counts.sort_by(|a, b| b.cmp(a));
    let top_two: usize = module_counts.iter().take(2).sum();

    let top = by_package.first();
    let primary_strong_package = top.filter(|t| t.strong > 0).map(|t| t.package.clone());
    let primary_strong_share = top.and_then(|t| optional_share(t.strong, strong));

    RecenteringBehaviorProfile {
        by_kind,
        by_package,
        primary_strong_package,
        primary_strong_share,
        source,
        strong,
        strong_modules: strong_by_module.len(),
        top_two_strong_module_share: optional_share(top_two, strong),
        weak: source.saturating_sub(strong),
    }
}

fn modules_of(classified: &[ClassifiedParticipant]) -> Vec<RecenteringBehaviorModule> {
    let mut rows: FxHashMap<&str, RecenteringBehaviorModule> = FxHashMap::default();
    for item in classified {
        if item.participant.kind != FileKind::Source {
            continue;
        }
        let row = rows
            .entry(item.participant.file.as_str())
            .or_insert_with(|| RecenteringBehaviorModule {
                conversion: 0,
                implementation: 0,
                module: item.participant.file.clone(),
                package: item.participant.package.clone(),
                return_count: 0,
                weak: 0,
            });
        match item.kind {
            RecenteringBehaviorEvidenceKind::Implementation => row.implementation += 1,
            RecenteringBehaviorEvidenceKind::Conversion => row.conversion += 1,
            RecenteringBehaviorEvidenceKind::Return => row.return_count += 1,
            RecenteringBehaviorEvidenceKind::Construction
            | RecenteringBehaviorEvidenceKind::ParameterConsumer => row.weak += 1,
        }
    }
    let mut out: Vec<RecenteringBehaviorModule> = rows.into_values().collect();
    out.sort_by(|a, b| js_locale_compare(&a.module, &b.module));
    out
}

fn relation_of(candidate: &ConceptOverlapCandidate) -> RelatedFamilyRelation {
    if !candidate.conversions.is_empty() {
        return RelatedFamilyRelation::Conversion;
    }
    if candidate
        .shapes
        .contains(&ConceptOverlapShape::NearEquivalent)
    {
        return RelatedFamilyRelation::NearEquivalent;
    }
    if candidate
        .shapes
        .contains(&ConceptOverlapShape::ProjectionLike)
    {
        return RelatedFamilyRelation::Projection;
    }
    if candidate
        .shapes
        .contains(&ConceptOverlapShape::StructurallyOverlapping)
    {
        return RelatedFamilyRelation::Structural;
    }
    RelatedFamilyRelation::Name
}

fn intersect_sorted(modules: &FxHashSet<&str>, within: &FxHashSet<&str>) -> Vec<String> {
    let mut out: Vec<String> = modules
        .iter()
        .filter(|module| within.contains(*module))
        .map(|module| (*module).to_string())
        .collect();
    out.sort();
    out
}

fn sites_of(rows: &[BoundaryModuleContribution], modules: &[String]) -> Vec<ModuleImportSites> {
    let module_set: FxHashSet<&str> = modules.iter().map(String::as_str).collect();
    let mut out: Vec<ModuleImportSites> = rows
        .iter()
        .filter(|row| module_set.contains(row.module.as_str()))
        .map(|row| ModuleImportSites {
            import_sites: row.import_sites,
            module: row.module.clone(),
        })
        .collect();
    out.sort_by(|a, b| js_locale_compare(&a.module, &b.module));
    out
}

fn build_boundary_use(
    from: &str,
    to: &str,
    target: &str,
    interaction: &BoundaryInteraction,
    importing: &FxHashSet<&str>,
    imported: &FxHashSet<&str>,
) -> RecenteringBoundaryUse {
    let src_names: FxHashSet<&str> = interaction
        .source_modules
        .iter()
        .map(|row| row.module.as_str())
        .collect();
    let dst_names: FxHashSet<&str> = interaction
        .destination_modules
        .iter()
        .map(|row| row.module.as_str())
        .collect();
    let concept_importing_modules = intersect_sorted(importing, &src_names);
    let concept_imported_modules = intersect_sorted(imported, &dst_names);
    let concept_import_sites_by_module =
        sites_of(&interaction.source_modules, &concept_importing_modules);
    let concept_imported_sites_by_module =
        sites_of(&interaction.destination_modules, &concept_imported_modules);

    RecenteringBoundaryUse {
        concept_imported_modules,
        concept_imported_sites_by_module,
        concept_importing_modules,
        concept_import_sites_by_module,
        destination_modules: interaction.breadth.destination_modules,
        foreign_package: if from == target {
            to.to_string()
        } else {
            from.to_string()
        },
        from: from.to_string(),
        import_sites: interaction.import_sites,
        source_modules: interaction.breadth.source_modules,
        to: to.to_string(),
    }
}

struct CollectionIndex<'a> {
    target: &'a str,
    ownership_by_seed: FxHashMap<&'a str, &'a ConceptOwnershipAnalysis>,
    locality_by_seed: FxHashMap<&'a str, &'a ConceptBehavioralLocality>,
    overlap_by_seed: FxHashMap<&'a str, Vec<&'a ConceptOverlapCandidate>>,
    anchored: FxHashSet<&'a str>,
    incoming_by_package: FxHashMap<&'a str, &'a BoundaryInteraction>,
    outgoing_by_package: FxHashMap<&'a str, &'a BoundaryInteraction>,
    incoming_edge_share: FxHashMap<&'a str, f64>,
}

impl<'a> CollectionIndex<'a> {
    fn new(input: &'a RecenteringCandidateInput<'a>) -> Self {
        let target = input.ownership.target.as_str();
        let ownership_by_seed = input
            .ownership
            .concepts
            .iter()
            .map(|item| (item.concept.id.as_str(), item))
            .collect();
        let locality_by_seed = input
            .locality
            .concepts
            .iter()
            .map(|item| (item.concept.id.as_str(), item))
            .collect();
        let mut overlap_by_seed: FxHashMap<&str, Vec<&ConceptOverlapCandidate>> =
            FxHashMap::default();
        for candidate in &input.overlap.candidates {
            for side in [&candidate.left, &candidate.right] {
                if !side.in_target {
                    continue;
                }
                overlap_by_seed
                    .entry(side.id.as_str())
                    .or_default()
                    .push(candidate);
            }
        }
        let anchored = input
            .anchors
            .iter()
            .map(|anchor| anchor.target.as_str())
            .collect();
        let incoming_by_package = input
            .boundary_interactions
            .incoming
            .iter()
            .map(|item| (item.from.as_str(), item))
            .collect();
        let outgoing_by_package = input
            .boundary_interactions
            .outgoing
            .iter()
            .map(|item| (item.to.as_str(), item))
            .collect();
        let incoming_edge_share = input
            .incoming_concentration
            .iter()
            .map(|row| (row.module.as_str(), row.share))
            .collect();

        Self {
            target,
            ownership_by_seed,
            locality_by_seed,
            overlap_by_seed,
            anchored,
            incoming_by_package,
            outgoing_by_package,
            incoming_edge_share,
        }
    }

    fn collect_family(
        &self,
        family: &ConceptFamily,
        input: &RecenteringCandidateInput<'_>,
    ) -> Option<RecenteringFacts> {
        let (Some(&ownership), Some(&locality), Some(distribution)) = (
            self.ownership_by_seed.get(family.seed.id.as_str()),
            self.locality_by_seed.get(family.seed.id.as_str()),
            family.distribution_analysis.as_ref(),
        ) else {
            return None;
        };

        let target = self.target;
        let seed = family.seed.declaration.package.as_str();
        let seed_file = family.seed.declaration.file.as_str();
        let package_of_module: FxHashMap<&str, &str> = locality
            .behavior
            .by_module
            .iter()
            .map(|row| (row.module.as_str(), row.package.as_str()))
            .collect();

        let overlaps = self
            .overlap_by_seed
            .get(family.seed.id.as_str())
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let conversions: Vec<ConceptConversion> = overlaps
            .iter()
            .flat_map(|c| c.conversions.iter().cloned())
            .collect();
        let mut attributed: FxHashSet<(&str, &str)> = ownership
            .behavior
            .participants
            .iter()
            .map(|item| (item.file.as_str(), item.symbol.as_str()))
            .collect();
        let mut participants = ownership.behavior.participants.clone();
        for conversion in &conversions {
            if !attributed.insert((conversion.file.as_str(), conversion.function.as_str())) {
                continue;
            }
            participants.push(ConceptBehaviorParticipant {
                file: conversion.file.clone(),
                kind: classify_file(&conversion.file),
                lines: None,
                member: BehaviorMemberKind::Function,
                package: package_of_module
                    .get(conversion.file.as_str())
                    .copied()
                    .unwrap_or("<root>")
                    .to_string(),
                role: BehaviorParticipantRole::Contract,
                symbol: conversion.function.clone(),
            });
        }
        let classified = classify_participants(family, &participants, &conversions);
        let behavior = profile_of(&classified);

        let source_rows: Vec<_> = locality
            .behavior
            .by_module
            .iter()
            .filter(|row| row.kind == FileKind::Source)
            .collect();
        let mut source_counts: Vec<usize> = source_rows.iter().map(|row| row.behaviors).collect();
        source_counts.sort_by(|a, b| b.cmp(a));
        let top_two_all: usize = source_counts.iter().take(2).sum();
        let locality_context = RecenteringLocalityContext {
            disconnected_modules: locality.traversal.disconnected_modules,
            disconnected_package_pairs: locality.traversal.disconnected_package_pairs,
            max_module_distance: locality.traversal.max_module_distance,
            modifiers: locality.shape.modifiers.clone(),
            primary_package_share: locality.concentration.primary_package_share,
            shape: locality.shape.primary,
            source_behaviors: locality.behavior.source,
            source_modules: locality.span.source_module_count,
            source_packages: locality.span.source_package_count,
            top_two_module_share: optional_share(top_two_all, locality.behavior.source),
        };

        let mut target_concept_modules: FxHashSet<&str> = FxHashSet::default();
        target_concept_modules.insert(seed_file);
        for item in &family.representations {
            if item.package == target {
                target_concept_modules.insert(item.file.as_str());
            }
        }
        for row in &source_rows {
            if row.package == target {
                target_concept_modules.insert(row.module.as_str());
            }
        }
        let foreign_concept_modules = |pkg: &str| -> FxHashSet<&str> {
            let mut set: FxHashSet<&str> = FxHashSet::default();
            for item in &family.representations {
                if item.package == pkg {
                    set.insert(item.file.as_str());
                }
            }
            for row in &source_rows {
                if row.package == pkg {
                    set.insert(row.module.as_str());
                }
            }
            set
        };

        let mut boundaries: Vec<RecenteringBoundaryUse> = Vec::new();
        for edge in &locality.span.boundary_edges {
            if edge.to == target {
                if let Some(&interaction) = self.incoming_by_package.get(edge.from.as_str()) {
                    let foreign = foreign_concept_modules(&edge.from);
                    boundaries.push(build_boundary_use(
                        &edge.from,
                        &edge.to,
                        target,
                        interaction,
                        &foreign,
                        &target_concept_modules,
                    ));
                }
            } else if edge.from == target
                && let Some(&interaction) = self.outgoing_by_package.get(edge.to.as_str())
            {
                let foreign = foreign_concept_modules(&edge.to);
                boundaries.push(build_boundary_use(
                    &edge.from,
                    &edge.to,
                    target,
                    interaction,
                    &target_concept_modules,
                    &foreign,
                ));
            }
        }

        let seed_import_sites: Vec<PackageImportSites> = input
            .boundary_interactions
            .incoming
            .iter()
            .filter_map(|interaction| {
                let sites = interaction
                    .destination_modules
                    .iter()
                    .find(|row| row.module == seed_file)
                    .map_or(0, |row| row.import_sites);
                (sites > 0).then(|| PackageImportSites {
                    import_sites: sites,
                    package: interaction.from.clone(),
                })
            })
            .collect();
        let covered: FxHashSet<&str> = boundaries.iter().map(|b| b.from.as_str()).collect();
        let consumer_boundaries: Vec<RecenteringBoundaryUse> = seed_import_sites
            .iter()
            .filter_map(|row| {
                if covered.contains(row.package.as_str()) {
                    return None;
                }
                let &interaction = self.incoming_by_package.get(row.package.as_str())?;
                let foreign = foreign_concept_modules(&row.package);
                Some(build_boundary_use(
                    &row.package,
                    target,
                    target,
                    interaction,
                    &foreign,
                    &target_concept_modules,
                ))
            })
            .collect();
        let seed_incoming_edge_share = self.incoming_edge_share.get(seed_file).copied();

        let source_couplings: Vec<RecenteringSourceCoupling> = locality
            .temporal
            .as_ref()
            .map_or(&[][..], |t| t.internal_couplings.as_slice())
            .iter()
            .filter(|pair| pair.context == CouplingContext::SourceSource)
            .map(|pair| RecenteringSourceCoupling {
                co_change_commits: pair.co_change_commits,
                left: pair.left.clone(),
                left_package: package_of_module
                    .get(pair.left.as_str())
                    .copied()
                    .unwrap_or("<root>")
                    .to_string(),
                right: pair.right.clone(),
                right_package: package_of_module
                    .get(pair.right.as_str())
                    .copied()
                    .unwrap_or("<root>")
                    .to_string(),
            })
            .collect();
        let history = locality
            .temporal
            .as_ref()
            .map(|_| RecenteringHistoricalContext {
                cross_package_couplings: source_couplings
                    .iter()
                    .filter(|pair| pair.left_package != pair.right_package)
                    .cloned()
                    .collect(),
                evolution_center: ownership.center.evolution.clone(),
                hotspot_modules: locality.change_surface.hotspot_modules,
                internal_source_couplings: source_couplings.len(),
            });

        let placement = CurrentArchitecturalPlacement {
            behavior_packages: locality.traversal.participating_packages.clone(),
            evolution_center: ownership.center.evolution.clone(),
            implementation_centers: ownership.center.implementations.clone(),
            representation_center: ownership.center.representation.clone(),
            seed_package: seed.to_string(),
            semantic_center: ownership.center.semantic.clone(),
            usage_center: ownership.center.usage.clone(),
        };

        let mut observed: FxHashSet<&str> = FxHashSet::default();
        for pkg in &ownership.center.implementations {
            observed.insert(pkg.as_str());
        }
        for pkg in [
            ownership.center.representation.as_deref(),
            ownership.center.usage.as_deref(),
            ownership.center.behavior.as_deref(),
            ownership.center.evolution.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            observed.insert(pkg);
        }
        for pkg in &placement.behavior_packages {
            observed.insert(pkg.as_str());
        }
        observed.remove(seed);

        let anchor_reason = input
            .anchors
            .iter()
            .find(|anchor| anchor.target == seed)
            .and_then(|anchor| anchor.reason.clone());
        let mut anchored_observed_packages: Vec<String> = observed
            .into_iter()
            .filter(|pkg| self.anchored.contains(pkg))
            .map(str::to_string)
            .collect();
        anchored_observed_packages.sort();

        let representation_boundaries: Vec<RepresentationBoundaryContext> = ownership
            .overlap
            .iter()
            .filter(|context| context.representation_boundary)
            .map(|context| {
                let candidate = overlaps.iter().copied().find(|item| {
                    item.left.id == context.other.id || item.right.id == context.other.id
                });
                RepresentationBoundaryContext {
                    converter_packages: context.conversion_packages.clone(),
                    explicit_bidirectional_conversion: candidate
                        .is_some_and(|c| c.bidirectional_conversion),
                    overlapping_concept: Some(context.other.clone()),
                    structural_overlap: candidate
                        .and_then(|c| c.structure.as_ref().map(|s| s.jaccard)),
                }
            })
            .collect();

        let intent = RecenteringIntentContext {
            anchored_observed_packages,
            anchor_reason,
            representation_boundaries,
            seed_anchored: self.anchored.contains(seed),
        };

        let related_families: Vec<RelatedFamily> = overlaps
            .iter()
            .map(|overlap_candidate| {
                let other = if overlap_candidate.left.id == family.seed.id {
                    &overlap_candidate.right
                } else {
                    &overlap_candidate.left
                };
                let converter_packages = ownership
                    .overlap
                    .iter()
                    .find(|context| context.other.id == other.id)
                    .map(|context| context.conversion_packages.clone())
                    .unwrap_or_default();
                RelatedFamily {
                    bidirectional: overlap_candidate.bidirectional_conversion,
                    concept: other.clone(),
                    converter_packages,
                    relation: relation_of(overlap_candidate),
                }
            })
            .collect();

        Some(RecenteringFacts {
            alignment: ownership.alignment,
            behavior,
            behavior_edges: locality.span.boundary_edges.clone(),
            behavior_modules: modules_of(&classified),
            boundaries,
            concept: ownership.concept.clone(),
            consumer_boundaries,
            contract_without_implementations: ownership
                .cautions
                .iter()
                .any(|caution| caution.kind == OwnershipCautionKind::NoImplementationEvidence),
            disconnected_pairs: locality
                .traversal
                .package_distances
                .iter()
                .filter(|pair| pair.outward.is_none() && pair.inward.is_none())
                .map(|pair| DisconnectedPackagePair {
                    left: pair.from.clone(),
                    right: pair.to.clone(),
                })
                .collect(),
            distribution: locality.distribution.clone(),
            distribution_shapes: distribution.shapes.clone(),
            halo: locality.halo,
            history,
            hotspot_modules: locality
                .temporal
                .as_ref()
                .map(|t| t.hotspots.iter().map(|row| row.module.clone()).collect())
                .unwrap_or_default(),
            intent,
            locality: locality_context,
            locality_cautions: locality.cautions.clone(),
            ownership_tensions: ownership.tensions.clone(),
            placement,
            reference_shares: distribution
                .references
                .by_package
                .iter()
                .map(|row| PackageShareEntry {
                    package: row.package.clone(),
                    share: row.share,
                })
                .collect(),
            related_families,
            representation_shares: distribution
                .representations
                .packages
                .iter()
                .map(|row| PackageShareEntry {
                    package: row.package.clone(),
                    share: optional_share(row.representations, distribution.representations.total)
                        .unwrap_or(0.0),
                })
                .collect(),
            seed: RecenteringSeedInfo {
                externally_used: family.seed.surface.externally_used,
                kind: family.seed.kind,
                module: seed_file.to_string(),
                package_public: family.seed.surface.package_public,
            },
            seed_import_sites,
            seed_incoming_edge_share,
            source_couplings,
        })
    }
}

#[must_use]
pub fn collect_recentering_candidates(
    input: &RecenteringCandidateInput<'_>,
    policy: &ConceptRecenteringPolicy,
) -> (
    Vec<RecenteringFacts>,
    Vec<RecenteringCandidate>,
    RecenteringCandidateSummary,
) {
    let index = CollectionIndex::new(input);
    let mut collected: Vec<RecenteringFacts> = Vec::new();
    let mut emitted: Vec<RecenteringCandidate> = Vec::new();

    for family in &input.inventory.families {
        let Some(facts) = index.collect_family(family, input) else {
            continue;
        };
        if let Some(candidate) = assess_recentering(&facts, policy) {
            emitted.push(candidate);
        }
        collected.push(facts);
    }

    sort_recentering_candidates(&mut emitted);
    let summary = summarize_candidates(&emitted, collected.len());
    (collected, emitted, summary)
}
