use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::distribution::FileChangeCouplingPair;
use crate::concepts::index_pairs_by_file;
use crate::concepts::inventory::{ConceptFamily, ConceptInventoryReport};
use crate::ordering::{js_locale_compare, share};

use super::generate::{name_affinity_with_generic, stable_property_name};
use super::types::{
    ConceptAssignability, ConceptOverlapCandidate, ConceptOverlapDimension,
    ConceptOverlapDistributionContext, ConceptOverlapEvidence, ConceptOverlapEvidenceKind,
    ConceptOverlapEvidenceValue, ConceptOverlapGeneration, ConceptOverlapPolicy,
    ConceptOverlapReport, ConceptOverlapShape, ConceptOverlapSummary,
    ConceptOverlapTemporalContext, ConceptOverlapUsageContext, ConceptPropertyOverlap,
    OverlapFacts, OverlapPairPlan, OverlapPairStructuralInput,
};

fn jaccard(shared: usize, left: usize, right: usize) -> f64 {
    let union = (left + right).saturating_sub(shared);
    share(shared, union)
}

#[must_use]
pub fn assess_overlap(
    facts: &OverlapFacts,
    policy: &ConceptOverlapPolicy,
) -> Option<ConceptOverlapCandidate> {
    let mut evidence: Vec<ConceptOverlapEvidence> = Vec::new();

    if let Some(name) = &facts.name
        && name.jaccard >= policy.name_min_jaccard
    {
        evidence.push(ConceptOverlapEvidence {
            dimension: ConceptOverlapDimension::Name,
            kind: ConceptOverlapEvidenceKind::NameTokenOverlap,
            value: ConceptOverlapEvidenceValue::Strings(name.shared_tokens.clone()),
        });
    }

    let structure = facts.structure.as_ref();
    let meaningful_shared =
        structure.map_or(0, |s| s.shared.len().saturating_sub(s.base_shared.len()));
    let property_gate = structure.is_some_and(|s| {
        meaningful_shared >= policy.properties_min_shared
            && s.jaccard >= policy.properties_min_jaccard
    });
    if let Some(s) = structure
        && property_gate
    {
        evidence.push(ConceptOverlapEvidence {
            dimension: ConceptOverlapDimension::Structure,
            kind: ConceptOverlapEvidenceKind::PropertyOverlap,
            value: ConceptOverlapEvidenceValue::Float(s.jaccard),
        });
    }

    let errors_without_own_overlap =
        structure.is_some_and(|s| !s.base_shared.is_empty() && meaningful_shared == 0);
    let assignable = facts
        .assignability
        .is_some_and(|a| a != ConceptAssignability::Neither)
        && !errors_without_own_overlap;
    if let Some(assignability) = facts.assignability
        && assignable
    {
        evidence.push(ConceptOverlapEvidence {
            dimension: ConceptOverlapDimension::Structure,
            kind: ConceptOverlapEvidenceKind::Assignability,
            value: ConceptOverlapEvidenceValue::String(assignability.as_str().to_string()),
        });
    }

    for conversion in &facts.conversions {
        evidence.push(ConceptOverlapEvidence {
            dimension: ConceptOverlapDimension::Conversion,
            kind: ConceptOverlapEvidenceKind::Conversion,
            value: ConceptOverlapEvidenceValue::String(format!(
                "{}: {} \u{2192} {}",
                conversion.function, conversion.from, conversion.to
            )),
        });
    }

    if let Some(usage) = &facts.usage
        && (!usage.shared_consumers.is_empty() || !usage.shared_modules.is_empty())
    {
        let value = if !usage.shared_consumers.is_empty() {
            usage.shared_consumers.clone()
        } else {
            usage.shared_modules.clone()
        };
        evidence.push(ConceptOverlapEvidence {
            dimension: ConceptOverlapDimension::Usage,
            kind: ConceptOverlapEvidenceKind::SharedConsumer,
            value: ConceptOverlapEvidenceValue::Strings(value),
        });
    }

    if let Some(dist) = &facts.distribution_context
        && dist.shared_packages.len() >= 2
    {
        evidence.push(ConceptOverlapEvidence {
            dimension: ConceptOverlapDimension::Distribution,
            kind: ConceptOverlapEvidenceKind::DistributionOverlap,
            value: ConceptOverlapEvidenceValue::Strings(dist.shared_packages.clone()),
        });
    }

    if let Some(temporal) = &facts.temporal_context {
        evidence.push(ConceptOverlapEvidence {
            dimension: ConceptOverlapDimension::Temporal,
            kind: ConceptOverlapEvidenceKind::TemporalCoupling,
            value: ConceptOverlapEvidenceValue::Int(temporal.co_change_commits),
        });
    }

    let dimensions: Vec<ConceptOverlapDimension> = ConceptOverlapDimension::ALL
        .iter()
        .copied()
        .filter(|dim| evidence.iter().any(|item| item.dimension == *dim))
        .collect();

    let has_conversion = !facts.conversions.is_empty();
    if dimensions.len() < policy.min_evidence_dimensions
        || !(property_gate || assignable || has_conversion)
    {
        return None;
    }

    let mut shapes: Vec<ConceptOverlapShape> = Vec::new();
    let near_equivalent = meaningful_shared >= policy.shapes_min_shared_properties
        && (facts.assignability == Some(ConceptAssignability::Both)
            || structure.is_some_and(|s| {
                s.jaccard >= policy.shapes_near_equivalent_min_jaccard
                    && s.compatible_shared.len() == s.shared.len()
            }));
    if near_equivalent {
        shapes.push(ConceptOverlapShape::NearEquivalent);
    }

    let smaller = structure.map_or(0, |s| {
        (s.shared.len() + s.left_only.len()).min(s.shared.len() + s.right_only.len())
    });
    let subset_share = match structure {
        Some(s) if smaller > 0 => share(s.compatible_shared.len(), smaller),
        _ => 0.0,
    };

    let projection_like = !near_equivalent
        && (matches!(
            facts.assignability,
            Some(ConceptAssignability::LeftToRight | ConceptAssignability::RightToLeft)
        ) || (structure.is_some()
            && meaningful_shared >= policy.shapes_min_shared_properties
            && subset_share >= policy.shapes_projection_min_subset_share));
    if projection_like {
        shapes.push(ConceptOverlapShape::ProjectionLike);
    }
    if has_conversion {
        shapes.push(ConceptOverlapShape::ConversionPair);
    }
    if (property_gate || assignable) && !near_equivalent && !projection_like {
        shapes.push(ConceptOverlapShape::StructurallyOverlapping);
    }

    let forward: FxHashSet<(&str, &str)> = facts
        .conversions
        .iter()
        .map(|item| (item.from.as_str(), item.to.as_str()))
        .collect();
    let bidirectional_conversion = facts
        .conversions
        .iter()
        .any(|item| forward.contains(&(item.to.as_str(), item.from.as_str())));

    Some(ConceptOverlapCandidate {
        assignability: facts.assignability,
        bidirectional_conversion,
        conversions: facts.conversions.clone(),
        cross_package: facts.left.package != facts.right.package,
        dimensions,
        distribution_context: facts.distribution_context.clone(),
        evidence,
        left: facts.left.clone(),
        name: facts.name.clone(),
        right: facts.right.clone(),
        shapes,
        structure: facts.structure.clone(),
        temporal_context: facts.temporal_context.clone(),
        usage: facts.usage.clone(),
    })
}

pub fn sort_candidates(candidates: &mut [ConceptOverlapCandidate]) {
    candidates.sort_by(|a, b| {
        b.dimensions
            .len()
            .cmp(&a.dimensions.len())
            .then_with(|| {
                let b_j = b.structure.as_ref().map_or(-1.0, |s| s.jaccard);
                let a_j = a.structure.as_ref().map_or(-1.0, |s| s.jaccard);
                b_j.total_cmp(&a_j)
            })
            .then_with(|| (!b.conversions.is_empty()).cmp(&(!a.conversions.is_empty())))
            .then_with(|| js_locale_compare(&a.left.id, &b.left.id))
            .then_with(|| js_locale_compare(&a.right.id, &b.right.id))
    });
}

#[must_use]
pub fn analyze_concept_overlap(
    plan: &OverlapPairPlan,
    inventory: &ConceptInventoryReport,
    change_coupling: Option<&[FileChangeCouplingPair]>,
    pair_facts: &[OverlapPairStructuralInput],
    policy: &ConceptOverlapPolicy,
) -> ConceptOverlapReport {
    let family_by_id: FxHashMap<&str, &ConceptFamily> = inventory
        .families
        .iter()
        .map(|f| (f.seed.id.as_str(), f))
        .collect();

    let family_sources_by_id: FxHashMap<&str, FxHashSet<&str>> = inventory
        .families
        .iter()
        .map(|f| {
            let sources: FxHashSet<&str> = f
                .evidence
                .iter()
                .filter_map(|item| item.source.as_ref().map(|src| src.symbol_id.as_str()))
                .collect();
            (f.seed.id.as_str(), sources)
        })
        .collect();

    let facts_by_pair: FxHashMap<(&str, &str), &OverlapPairStructuralInput> = pair_facts
        .iter()
        .map(|f| ((f.left_key.as_str(), f.right_key.as_str()), f))
        .collect();

    let coupling_by_file: FxHashMap<&str, Vec<&FileChangeCouplingPair>> =
        change_coupling.map_or_else(FxHashMap::default, index_pairs_by_file);

    let generic: FxHashSet<&str> = policy.generic_tokens.iter().map(String::as_str).collect();
    let error_base: FxHashSet<&str> = policy.error_base_names.iter().map(String::as_str).collect();

    let mut candidates: Vec<ConceptOverlapCandidate> = Vec::new();

    for pair in &plan.pairs {
        let structural = facts_by_pair
            .get(&(pair.left_key.as_str(), pair.right_key.as_str()))
            .copied();

        let data_like_pair = structural.is_some_and(|s| s.left_data_like && s.right_data_like);
        let conversions = if data_like_pair {
            let mut list = Vec::new();
            if let Some(fwd) = plan
                .conversion_index
                .get(pair.left.id.as_str())
                .and_then(|targets| targets.get(pair.right.id.as_str()))
            {
                list.extend(fwd.iter().cloned());
            }
            if let Some(rev) = plan
                .conversion_index
                .get(pair.right.id.as_str())
                .and_then(|targets| targets.get(pair.left.id.as_str()))
            {
                list.extend(rev.iter().cloned());
            }
            list
        } else {
            Vec::new()
        };

        let name = name_affinity_with_generic(&pair.left.name, &pair.right.name, &generic);

        let (structure, assignability) = if let Some(s) = structural
            && s.has_structure
        {
            let base_shared: Vec<String> = if s.left_error_like && s.right_error_like {
                s.shared_properties
                    .iter()
                    .filter(|prop| error_base.contains(prop.as_str()))
                    .map(|prop| stable_property_name(prop))
                    .collect()
            } else {
                Vec::new()
            };
            let shared_len = s.shared_properties.len();
            let prop_overlap = ConceptPropertyOverlap {
                base_shared,
                compatible_shared: s
                    .compatible_shared_properties
                    .iter()
                    .map(|p| stable_property_name(p))
                    .collect(),
                jaccard: jaccard(shared_len, s.left_property_count, s.right_property_count),
                left_only: s
                    .left_only_properties
                    .iter()
                    .map(|p| stable_property_name(p))
                    .collect(),
                right_only: s
                    .right_only_properties
                    .iter()
                    .map(|p| stable_property_name(p))
                    .collect(),
                shared: s
                    .shared_properties
                    .iter()
                    .map(|p| stable_property_name(p))
                    .collect(),
                shared_over_left: share(shared_len, s.left_property_count),
                shared_over_right: share(shared_len, s.right_property_count),
            };
            (Some(prop_overlap), s.assignability)
        } else {
            (None, None)
        };

        let (usage, distribution_context) = if let (Some(left_fam), Some(right_fam)) = (
            family_by_id.get(pair.left.id.as_str()).copied(),
            family_by_id.get(pair.right.id.as_str()).copied(),
        ) {
            let mut exclude: FxHashSet<String> = FxHashSet::default();
            exclude.insert(pair.left.id.clone());
            exclude.insert(pair.right.id.clone());
            for item in &conversions {
                exclude.insert(format!("{}#{}", item.file, item.function));
                let owner_name = item.function.split('.').next().unwrap_or(&item.function);
                exclude.insert(format!("{}#{owner_name}", item.file));
            }
            let mut shared_consumers: Vec<String> =
                if let (Some(left_sources), Some(right_sources)) = (
                    family_sources_by_id.get(pair.left.id.as_str()),
                    family_sources_by_id.get(pair.right.id.as_str()),
                ) {
                    left_sources
                        .iter()
                        .copied()
                        .filter(|&id| !exclude.contains(id) && right_sources.contains(id))
                        .map(str::to_string)
                        .collect()
                } else {
                    Vec::new()
                };
            shared_consumers.sort();

            let right_modules: FxHashSet<&str> = right_fam
                .distribution
                .modules
                .iter()
                .map(String::as_str)
                .collect();
            let mut shared_modules: Vec<String> = left_fam
                .distribution
                .modules
                .iter()
                .filter(|file| {
                    right_modules.contains(file.as_str())
                        && file.as_str() != pair.left.file.as_str()
                        && file.as_str() != pair.right.file.as_str()
                })
                .cloned()
                .collect();
            shared_modules.sort();

            let right_packages: FxHashSet<&str> = right_fam
                .distribution
                .packages
                .iter()
                .map(String::as_str)
                .collect();
            let mut shared_packages: Vec<String> = left_fam
                .distribution
                .packages
                .iter()
                .filter(|pkg| right_packages.contains(pkg.as_str()))
                .cloned()
                .collect();
            shared_packages.sort();

            let mut dist_shared_modules: Vec<String> = left_fam
                .distribution
                .modules
                .iter()
                .filter(|file| right_modules.contains(file.as_str()))
                .cloned()
                .collect();
            dist_shared_modules.sort();

            (
                Some(ConceptOverlapUsageContext {
                    shared_consumers,
                    shared_modules,
                }),
                Some(ConceptOverlapDistributionContext {
                    package_jaccard: jaccard(
                        shared_packages.len(),
                        left_fam.distribution.packages.len(),
                        right_fam.distribution.packages.len(),
                    ),
                    shared_modules: dist_shared_modules,
                    shared_packages,
                }),
            )
        } else {
            (None, None)
        };

        let temporal_context = if pair.left.file != pair.right.file {
            coupling_by_file
                .get(pair.left.file.as_str())
                .and_then(|list| {
                    list.iter()
                        .copied()
                        .find(|item| item.left == pair.right.file || item.right == pair.right.file)
                })
                .map(|cp| {
                    let left_is_left = cp.left == pair.left.file;
                    ConceptOverlapTemporalContext {
                        co_change_commits: cp.co_change_commits,
                        context: cp.context,
                        jaccard: cp.jaccard,
                        left_conditional: if left_is_left {
                            cp.left_conditional
                        } else {
                            cp.right_conditional
                        },
                        right_conditional: if left_is_left {
                            cp.right_conditional
                        } else {
                            cp.left_conditional
                        },
                        static_path: cp.static_path,
                    }
                })
        } else {
            None
        };

        let facts = OverlapFacts {
            assignability,
            conversions,
            distribution_context,
            left: pair.left.clone(),
            name,
            right: pair.right.clone(),
            structure,
            temporal_context,
            usage,
        };
        if let Some(candidate) = assess_overlap(&facts, policy) {
            candidates.push(candidate);
        }
    }

    sort_candidates(&mut candidates);

    let with_shape = |shape: ConceptOverlapShape| {
        candidates
            .iter()
            .filter(|c| c.shapes.contains(&shape))
            .count()
    };

    ConceptOverlapReport {
        generation: ConceptOverlapGeneration {
            candidates: candidates.len(),
            indexed_declarations: plan.indexed_declarations,
            pairs_compared: plan.pairs.len(),
            pairs_generated: plan.pairs_generated,
            seeds: plan.seeds,
        },
        summary: ConceptOverlapSummary {
            bidirectional_conversion_pairs: candidates
                .iter()
                .filter(|c| c.bidirectional_conversion)
                .count(),
            candidates: candidates.len(),
            conversion_pairs: with_shape(ConceptOverlapShape::ConversionPair),
            cross_package_candidates: candidates.iter().filter(|c| c.cross_package).count(),
            near_equivalent: with_shape(ConceptOverlapShape::NearEquivalent),
            projection_like: with_shape(ConceptOverlapShape::ProjectionLike),
            structurally_overlapping: with_shape(ConceptOverlapShape::StructurallyOverlapping),
        },
        candidates,
        target: plan.target.clone(),
    }
}
