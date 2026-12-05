use std::collections::{BTreeMap, BTreeSet};

use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::distribution::FileChangeCouplingPair;
use crate::concepts::index_pairs_by_file;
use crate::concepts::inventory::ConceptSeedKind;
use crate::concepts::ownership::{ConceptOwnershipAnalysis, OwnershipCautionKind};
use crate::discovery::{FileKind, ModuleRoleKind, classify_file};
use crate::ordering::js_locale_compare;

use super::traversal::{Distances, StaticIndex, adjacency_of, measure_traversal};
use super::types::{
    BehaviorRole, BehavioralLocalityCaution, BehavioralLocalityCautionKind,
    BehavioralLocalityModifier, BehavioralLocalityPolicy, BehavioralLocalityShape,
    BehavioralLocalityShapeResult, ConceptBehaviorConcentration, ConceptBehaviorCoupling,
    ConceptBehaviorHotspot, ConceptBehaviorMap, ConceptBehaviorModule, ConceptBehaviorPackage,
    ConceptBehaviorSpan, ConceptBehaviorTemporalContext, ConceptBehavioralLocality,
    ConceptBehavioralLocalityInput, ConceptBehavioralLocalityReport,
    ConceptBehavioralLocalitySummary, ConceptChangeSurface, ConceptDistributionSlot,
    ConceptExternalCompanion, ConceptLocalityDistribution, ConceptReferenceHalo,
    ConceptTraversalOrigin, LocalityFacts,
};

fn optional_share(part: usize, total: usize) -> Option<f64> {
    if total == 0 {
        None
    } else {
        Some(part as f64 / total as f64)
    }
}

#[must_use]
pub fn assess_locality(
    facts: LocalityFacts,
    policy: &BehavioralLocalityPolicy,
) -> ConceptBehavioralLocality {
    let source = facts.behavior.source;
    let broad = facts.concept.kind != ConceptSeedKind::Class
        && facts.halo.modules >= policy.behavior_light_min_reference_modules;

    let primary_shape = if source < policy.support_min_source_behaviors {
        if broad {
            BehavioralLocalityShape::BehaviorLight
        } else {
            BehavioralLocalityShape::InsufficientEvidence
        }
    } else if source <= policy.behavior_light_max_source_behaviors && broad {
        BehavioralLocalityShape::BehaviorLight
    } else if facts.span.source_package_count <= 1 {
        if facts.span.source_module_count >= policy.single_package_distributed_min_modules {
            BehavioralLocalityShape::SinglePackageDistributed
        } else {
            BehavioralLocalityShape::Local
        }
    } else {
        let breadth = facts.traversal.max_module_distance.unwrap_or(0)
            >= policy.cross_package_distributed_min_traversal_distance
            || facts.traversal.disconnected_package_pairs > 0
            || facts.traversal.disconnected_modules > 0;
        if facts.span.source_module_count >= policy.cross_package_distributed_min_modules
            && (facts.span.source_package_count >= policy.cross_package_distributed_min_packages
                || breadth)
        {
            BehavioralLocalityShape::CrossPackageDistributed
        } else {
            BehavioralLocalityShape::CrossPackageLocalized
        }
    };

    let mut modifiers: Vec<BehavioralLocalityModifier> = Vec::new();
    let implementation_packages: FxHashSet<&str> = facts
        .behavior
        .by_module
        .iter()
        .filter(|row| row.kind == FileKind::Source && row.implementation_behaviors > 0)
        .map(|row| row.package.as_str())
        .collect();
    if implementation_packages.len() >= policy.parallel_implementations_min_packages {
        modifiers.push(BehavioralLocalityModifier::ParallelImplementations);
    }

    let mut cautions: Vec<BehavioralLocalityCaution> = Vec::new();
    if facts.contract_without_implementations {
        cautions.push(BehavioralLocalityCaution {
            detail: "explicit behavior only; structural object-conformance implementations may be missing".to_string(),
            kind: BehavioralLocalityCautionKind::StructuralConformanceUnobserved,
        });
    }
    let contextual = facts.behavior.test + facts.behavior.story;
    if contextual > 0 && contextual > source {
        cautions.push(BehavioralLocalityCaution {
            detail: format!(
                "{contextual} test/story behaviors beside {source} source; the shape reads source only"
            ),
            kind: BehavioralLocalityCautionKind::TestHeavyBehavior,
        });
    }
    let claims_spread = matches!(
        primary_shape,
        BehavioralLocalityShape::SinglePackageDistributed
            | BehavioralLocalityShape::CrossPackageLocalized
            | BehavioralLocalityShape::CrossPackageDistributed
    );
    if claims_spread && source < policy.support_sparse_source_behaviors {
        cautions.push(BehavioralLocalityCaution {
            detail: format!(
                "{source} source behaviors; below {} the shape rests on little",
                policy.support_sparse_source_behaviors
            ),
            kind: BehavioralLocalityCautionKind::SparseSourceBehavior,
        });
    }
    if facts.traversal.disconnected_package_pairs > 0 || facts.traversal.disconnected_modules > 0 {
        let mut parts: Vec<String> = Vec::new();
        if facts.traversal.disconnected_package_pairs > 0 {
            parts.push(format!(
                "{} behavior package pairs reach neither way",
                facts.traversal.disconnected_package_pairs
            ));
        }
        if facts.traversal.disconnected_modules > 0 {
            parts.push(format!(
                "{} source modules with no static path to the seed module",
                facts.traversal.disconnected_modules
            ));
        }
        cautions.push(BehavioralLocalityCaution {
            detail: parts.join("; "),
            kind: BehavioralLocalityCautionKind::DisconnectedStaticPath,
        });
    }
    if facts.temporal.is_some() && facts.foreign_source_behavior {
        cautions.push(BehavioralLocalityCaution {
            detail: "churn and hotspots cover the target only; foreign behavior modules show coupling at most".to_string(),
            kind: BehavioralLocalityCautionKind::TargetScopedHistory,
        });
    }

    ConceptBehavioralLocality {
        anchored: facts.anchored,
        behavior: facts.behavior,
        cautions,
        change_surface: facts.change_surface,
        concentration: facts.concentration,
        concept: facts.concept,
        distribution: facts.distribution,
        halo: facts.halo,
        shape: BehavioralLocalityShapeResult {
            primary: primary_shape,
            modifiers,
        },
        span: facts.span,
        temporal: facts.temporal,
        traversal: facts.traversal,
    }
}

pub(super) struct TaggedParticipant {
    pub(super) file: String,
    pub(super) kind: FileKind,
    pub(super) package: String,
    pub(super) roles: Vec<BehaviorRole>,
}

pub(super) fn build_behavior_map(
    participants: &[TaggedParticipant],
    roles: &FxHashMap<String, ModuleRoleKind>,
) -> ConceptBehaviorMap {
    let mut modules: FxHashMap<&str, ConceptBehaviorModule> = FxHashMap::default();
    let mut source_count = 0usize;
    let mut test_count = 0usize;
    let mut story_count = 0usize;
    let mut other_count = 0usize;

    for item in participants {
        match item.kind {
            FileKind::Source => source_count += 1,
            FileKind::Test => test_count += 1,
            FileKind::Story => story_count += 1,
            FileKind::Config | FileKind::Other => other_count += 1,
        }
        let row = modules
            .entry(item.file.as_str())
            .or_insert_with(|| ConceptBehaviorModule {
                behaviors: 0,
                contract_behaviors: 0,
                conversion_behaviors: 0,
                implementation_behaviors: 0,
                kind: item.kind,
                module: item.file.clone(),
                package: item.package.clone(),
                role: roles.get(&item.file).copied(),
            });
        row.behaviors += 1;
        if item.roles.contains(&BehaviorRole::Contract) {
            row.contract_behaviors += 1;
        }
        if item.roles.contains(&BehaviorRole::Implementation) {
            row.implementation_behaviors += 1;
        }
        if item.roles.contains(&BehaviorRole::Conversion) {
            row.conversion_behaviors += 1;
        }
    }

    let mut by_module: Vec<ConceptBehaviorModule> = modules.into_values().collect();
    by_module.sort_by(|a, b| js_locale_compare(&a.module, &b.module));

    let mut packages: FxHashMap<&str, ConceptBehaviorPackage> = FxHashMap::default();
    for row in &by_module {
        let pkg = packages
            .entry(row.package.as_str())
            .or_insert_with(|| ConceptBehaviorPackage {
                behaviors: 0,
                contract_behaviors: 0,
                conversion_behaviors: 0,
                implementation_behaviors: 0,
                modules: 0,
                package: row.package.clone(),
                source_behaviors: 0,
                source_modules: 0,
                story_behaviors: 0,
                test_behaviors: 0,
            });
        pkg.behaviors += row.behaviors;
        pkg.contract_behaviors += row.contract_behaviors;
        pkg.implementation_behaviors += row.implementation_behaviors;
        pkg.conversion_behaviors += row.conversion_behaviors;
        pkg.modules += 1;
        match row.kind {
            FileKind::Source => {
                pkg.source_behaviors += row.behaviors;
                pkg.source_modules += 1;
            }
            FileKind::Test => pkg.test_behaviors += row.behaviors,
            FileKind::Story => pkg.story_behaviors += row.behaviors,
            FileKind::Config | FileKind::Other => {}
        }
    }

    let mut by_package: Vec<ConceptBehaviorPackage> = packages.into_values().collect();
    by_package.sort_by(|a, b| {
        b.behaviors
            .cmp(&a.behaviors)
            .then_with(|| js_locale_compare(&a.package, &b.package))
    });

    ConceptBehaviorMap {
        by_module,
        by_package,
        other: other_count,
        source: source_count,
        story: story_count,
        test: test_count,
        total: participants.len(),
    }
}

pub(super) fn primary_share_leader(
    rows: &[(String, Option<f64>)],
) -> (Option<String>, Option<f64>) {
    let mut eligible: Vec<(&str, f64)> = rows
        .iter()
        .filter_map(|(name, share_val)| {
            share_val
                .filter(|&val| val > 0.0)
                .map(|val| (name.as_str(), val))
        })
        .collect();
    eligible.sort_by(|a, b| {
        b.1.total_cmp(&a.1)
            .then_with(|| js_locale_compare(a.0, b.0))
    });
    match eligible.first() {
        Some(&(name, val)) => (Some(name.to_string()), Some(val)),
        None => (None, None),
    }
}

struct TemporalIndex<'a> {
    aggregators: &'a FxHashSet<String>,
    hotspots: FxHashMap<&'a str, (usize, f64)>,
    package_of: &'a FxHashMap<String, String>,
    pairs_by_file: FxHashMap<&'a str, Vec<&'a FileChangeCouplingPair>>,
}

fn temporal_of(
    modules: &BTreeSet<String>,
    index: &TemporalIndex<'_>,
) -> ConceptBehaviorTemporalContext {
    let mut hotspots: Vec<ConceptBehaviorHotspot> = Vec::new();
    let mut internal: BTreeMap<(String, String), ConceptBehaviorCoupling> = BTreeMap::new();
    let mut external: Vec<ConceptExternalCompanion> = Vec::new();

    for module in modules {
        if let Some(&(commits, commit_percentile)) = index.hotspots.get(module.as_str()) {
            hotspots.push(ConceptBehaviorHotspot {
                module: module.clone(),
                commits,
                commit_percentile,
            });
        }
        if let Some(pairs) = index.pairs_by_file.get(module.as_str()) {
            for &pair in pairs {
                let partner = if pair.left == *module {
                    &pair.right
                } else {
                    &pair.left
                };
                if modules.contains(partner) {
                    internal.insert(
                        (pair.left.clone(), pair.right.clone()),
                        ConceptBehaviorCoupling {
                            aggregator_mediated: index.aggregators.contains(&pair.left)
                                || index.aggregators.contains(&pair.right),
                            co_change_commits: pair.co_change_commits,
                            context: pair.context,
                            jaccard: pair.jaccard,
                            left: pair.left.clone(),
                            left_conditional: pair.left_conditional,
                            right: pair.right.clone(),
                            right_conditional: pair.right_conditional,
                            static_path: pair.static_path,
                        },
                    );
                } else {
                    let external_package = index
                        .package_of
                        .get(partner)
                        .cloned()
                        .unwrap_or_else(|| "<root>".to_string());
                    external.push(ConceptExternalCompanion {
                        co_change_commits: pair.co_change_commits,
                        context: pair.context,
                        external: partner.clone(),
                        external_package,
                        module: module.clone(),
                    });
                }
            }
        }
    }

    external.sort_by(|a, b| {
        b.co_change_commits
            .cmp(&a.co_change_commits)
            .then_with(|| js_locale_compare(&a.module, &b.module))
            .then_with(|| js_locale_compare(&a.external, &b.external))
    });

    let mut internal_couplings: Vec<ConceptBehaviorCoupling> = internal.into_values().collect();
    internal_couplings.sort_by(|a, b| {
        b.co_change_commits
            .cmp(&a.co_change_commits)
            .then_with(|| js_locale_compare(&a.left, &b.left))
            .then_with(|| js_locale_compare(&a.right, &b.right))
    });

    ConceptBehaviorTemporalContext {
        external_companions: external,
        hotspots,
        internal_couplings,
    }
}

#[must_use]
pub fn analyze_concept_behavioral_locality(
    input: &ConceptBehavioralLocalityInput<'_>,
    policy: &BehavioralLocalityPolicy,
) -> ConceptBehavioralLocalityReport {
    let aggregators: FxHashSet<String> = input
        .module_roles
        .iter()
        .filter(|(_, role)| **role == ModuleRoleKind::Aggregator)
        .map(|(file, _)| file.clone())
        .collect();

    let package_adj = adjacency_of(input.module_edges.iter().filter_map(|edge| {
        let from_pkg = input.package_by_file.get(&edge.from_file)?;
        let to_pkg = input.package_by_file.get(&edge.to_file)?;
        (from_pkg != to_pkg).then(|| (from_pkg.clone(), to_pkg.clone()))
    }));

    let mut static_index = StaticIndex {
        modules: Distances::new(
            adjacency_of(
                input
                    .module_edges
                    .iter()
                    .map(|e| (e.from_file.clone(), e.to_file.clone())),
            ),
            Some(&aggregators),
        ),
        packages: Distances::new(package_adj, None),
    };

    let temporal_index = input.temporal.and_then(|t| {
        if !(t.change_coupling_available && t.hotspots_available) {
            return None;
        }
        let pairs_by_file = index_pairs_by_file(&t.file_pairs);
        let hotspots: FxHashMap<&str, (usize, f64)> = t
            .hotspots
            .iter()
            .map(|h| (h.file.as_str(), (h.commits, h.commit_percentile)))
            .collect();
        Some(TemporalIndex {
            aggregators: &aggregators,
            hotspots,
            package_of: input.package_by_file,
            pairs_by_file,
        })
    });

    let mut conversions_by_seed: FxHashMap<&str, Vec<(&str, &str)>> = FxHashMap::default();
    for candidate in &input.overlap.candidates {
        for side in [&candidate.left, &candidate.right] {
            if !side.in_target {
                continue;
            }
            let entry = conversions_by_seed.entry(side.id.as_str()).or_default();
            for conv in &candidate.conversions {
                entry.push((conv.file.as_str(), conv.function.as_str()));
            }
        }
    }

    let ownership_by_seed: FxHashMap<&str, &ConceptOwnershipAnalysis> = input
        .ownership
        .concepts
        .iter()
        .map(|item| (item.concept.id.as_str(), item))
        .collect();

    let mut concepts: Vec<ConceptBehavioralLocality> = Vec::new();
    for family in &input.inventory.families {
        let (Some(ownership), Some(analysis)) = (
            ownership_by_seed.get(family.seed.id.as_str()).copied(),
            family.distribution_analysis.as_ref(),
        ) else {
            continue;
        };

        let mut participants: Vec<TaggedParticipant> =
            Vec::with_capacity(ownership.behavior.participants.len());
        let mut participant_index: FxHashMap<(&str, &str), usize> = FxHashMap::default();
        for item in &ownership.behavior.participants {
            let idx = participants.len();
            participant_index.insert((item.file.as_str(), item.symbol.as_str()), idx);
            participants.push(TaggedParticipant {
                file: item.file.clone(),
                kind: item.kind,
                package: item.package.clone(),
                roles: vec![BehaviorRole::from(item.role)],
            });
        }

        if let Some(convs) = conversions_by_seed.get(family.seed.id.as_str()) {
            for &(conv_file, conv_fn) in convs {
                let key = (conv_file, conv_fn);
                if let Some(&idx) = participant_index.get(&key) {
                    let existing = &mut participants[idx];
                    if !existing.roles.contains(&BehaviorRole::Conversion) {
                        existing.roles.push(BehaviorRole::Conversion);
                    }
                    continue;
                }
                let pkg = input
                    .package_by_file
                    .get(conv_file)
                    .cloned()
                    .unwrap_or_else(|| "<root>".to_string());
                let idx = participants.len();
                participant_index.insert(key, idx);
                participants.push(TaggedParticipant {
                    file: conv_file.to_string(),
                    kind: classify_file(conv_file),
                    package: pkg,
                    roles: vec![BehaviorRole::Contract, BehaviorRole::Conversion],
                });
            }
        }

        let behavior = build_behavior_map(&participants, input.module_roles);
        let source_rows: Vec<&ConceptBehaviorModule> = behavior
            .by_module
            .iter()
            .filter(|row| row.kind == FileKind::Source)
            .collect();
        let source_modules: Vec<String> = source_rows.iter().map(|r| r.module.clone()).collect();
        let source_packages: Vec<String> = source_rows
            .iter()
            .map(|r| r.package.clone())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();

        let origin = ConceptTraversalOrigin {
            module: family.seed.declaration.file.clone(),
            package: family.seed.declaration.package.clone(),
        };
        let (traversal, boundary_edges) = measure_traversal(
            origin.clone(),
            &source_modules,
            &source_packages,
            &mut static_index,
        );

        let all_modules: BTreeSet<String> = behavior
            .by_module
            .iter()
            .map(|r| r.module.clone())
            .collect();
        let temporal_ctx = temporal_index
            .as_ref()
            .map(|idx| temporal_of(&all_modules, idx));

        let coupled: FxHashSet<&str> = temporal_ctx
            .as_ref()
            .map(|t| {
                t.internal_couplings
                    .iter()
                    .flat_map(|c| [c.left.as_str(), c.right.as_str()])
                    .collect()
            })
            .unwrap_or_default();
        let hotspot_modules: FxHashSet<&str> = temporal_ctx
            .as_ref()
            .map(|t| t.hotspots.iter().map(|h| h.module.as_str()).collect())
            .unwrap_or_default();

        let pkg_shares: Vec<(String, Option<f64>)> = behavior
            .by_package
            .iter()
            .map(|row| {
                (
                    row.package.clone(),
                    optional_share(row.source_behaviors, behavior.source),
                )
            })
            .collect();
        let (primary_package, primary_package_share) = primary_share_leader(&pkg_shares);

        let mod_shares: Vec<(String, Option<f64>)> = source_rows
            .iter()
            .map(|row| {
                (
                    row.module.clone(),
                    optional_share(row.behaviors, behavior.source),
                )
            })
            .collect();
        let (primary_module, primary_module_share) = primary_share_leader(&mod_shares);

        let change_surface = ConceptChangeSurface {
            converter_modules: source_rows
                .iter()
                .filter(|r| r.conversion_behaviors > 0)
                .count(),
            hotspot_modules: source_rows
                .iter()
                .filter(|r| hotspot_modules.contains(r.module.as_str()))
                .count(),
            implementation_modules: source_rows
                .iter()
                .filter(|r| r.implementation_behaviors > 0)
                .count(),
            packages: source_packages.len(),
            source_modules: source_modules.len(),
            strongly_coupled_behavior_modules: coupled.len(),
        };

        let span = ConceptBehaviorSpan {
            package_boundary_count: boundary_edges.len(),
            boundary_edges,
            module_count: behavior.by_module.len(),
            package_count: behavior.by_package.len(),
            source_module_count: source_modules.len(),
            source_package_count: source_packages.len(),
        };

        let foreign_source_behavior = source_packages
            .iter()
            .any(|pkg| pkg.as_str() != input.target);
        let contract_without_implementations = ownership
            .cautions
            .iter()
            .any(|c| c.kind == OwnershipCautionKind::NoImplementationEvidence);

        let facts = LocalityFacts {
            anchored: input.anchor.is_some_and(|a| a.target == origin.package),
            behavior,
            change_surface,
            concentration: ConceptBehaviorConcentration {
                primary_module,
                primary_module_share,
                primary_package,
                primary_package_share,
            },
            concept: ownership.concept.clone(),
            distribution: ConceptLocalityDistribution {
                representation: ConceptDistributionSlot {
                    package: analysis.representations.primary_package.clone(),
                    share: analysis.representations.primary_share,
                },
                usage: ConceptDistributionSlot {
                    package: analysis.references.primary_package.clone(),
                    share: analysis.references.primary_share,
                },
            },
            halo: ConceptReferenceHalo {
                modules: analysis.references.by_module.len(),
                packages: analysis.references.package_count,
                references: analysis.references.total,
            },
            span,
            temporal: temporal_ctx,
            traversal,
            contract_without_implementations,
            foreign_source_behavior,
        };
        concepts.push(assess_locality(facts, policy));
    }

    let count_shape = |shape: BehavioralLocalityShape| {
        concepts.iter().filter(|c| c.shape.primary == shape).count()
    };

    let summary = ConceptBehavioralLocalitySummary {
        analyzed: concepts.len(),
        behavior_light: count_shape(BehavioralLocalityShape::BehaviorLight),
        cross_package_distributed: count_shape(BehavioralLocalityShape::CrossPackageDistributed),
        cross_package_localized: count_shape(BehavioralLocalityShape::CrossPackageLocalized),
        insufficient_evidence: count_shape(BehavioralLocalityShape::InsufficientEvidence),
        local: count_shape(BehavioralLocalityShape::Local),
        parallel_implementations: concepts
            .iter()
            .filter(|c| {
                c.shape
                    .modifiers
                    .contains(&BehavioralLocalityModifier::ParallelImplementations)
            })
            .count(),
        single_package_distributed: count_shape(BehavioralLocalityShape::SinglePackageDistributed),
    };

    ConceptBehavioralLocalityReport {
        concepts,
        summary,
        target: input.target.to_string(),
    }
}
