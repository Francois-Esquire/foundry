use std::collections::BTreeMap;

use crate::ordering::sorted_unique;
use crate::workspace::concepts::{WorkspaceConceptDirection, WorkspaceConceptDirectionKind};
use crate::workspace::{edge_id, pair_id};

use super::context::{Context, ev, reviews_for, support_of, two_sided};
use super::types::{
    WorkspaceDirectionPattern, WorkspacePackagePairPattern, WorkspacePairConceptRoles,
    WorkspacePairEvolution, WorkspacePairGraphInfo, WorkspacePatternEvidenceSource,
};

pub(super) fn pairs_of(context: &Context<'_>) -> Vec<WorkspacePackagePairPattern> {
    let policy = context.policy;
    let mut grouped: BTreeMap<String, Vec<&WorkspaceConceptDirection>> = BTreeMap::new();
    for dir in &context.concepts.directions {
        grouped
            .entry(edge_id(&dir.from, &dir.to))
            .or_default()
            .push(dir);
    }

    grouped
        .into_iter()
        .filter_map(|(id, dirs)| {
            let first = *dirs.first()?;
            let from = first.from.as_str();
            let to = first.to.as_str();
            let of_kind = |kind: WorkspaceConceptDirectionKind| -> Vec<String> {
                sorted_unique(
                    dirs.iter()
                        .filter(|d| d.kind == kind)
                        .flat_map(|d| d.concepts.iter().cloned()),
                )
            };
            let concept_roles = WorkspacePairConceptRoles {
                behavior: of_kind(WorkspaceConceptDirectionKind::SemanticToBehavior),
                conversion: of_kind(WorkspaceConceptDirectionKind::SemanticToConversion),
                implementation: of_kind(WorkspaceConceptDirectionKind::SemanticToImplementation),
                representation: of_kind(WorkspaceConceptDirectionKind::SemanticToRepresentation),
                usage: of_kind(WorkspaceConceptDirectionKind::SemanticToUsage),
            };
            let all = sorted_unique(
                concept_roles
                    .behavior
                    .iter()
                    .chain(&concept_roles.conversion)
                    .chain(&concept_roles.implementation)
                    .chain(&concept_roles.representation)
                    .chain(&concept_roles.usage)
                    .cloned(),
            );
            let couplings = context.pair_couplings(from, to);
            let conversions = context
                .conversions
                .get(&pair_id(from, to))
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let conversion_pairs: Vec<String> = conversions.iter().map(|p| p.id.clone()).collect();
            let reviews = reviews_for(context, all.clone(), |f| {
                f.gravity_center.as_deref() == Some(to)
            });

            let mut patterns = Vec::new();
            let mut observations = vec![ev(
                WorkspacePatternEvidenceSource::WorkspaceConcepts,
                "semantic-direction",
                vec![id.clone()],
                Some(serde_json::json!(all.len())),
            )];

            if concept_roles.implementation.len() >= policy.support_min_concepts {
                patterns.push(WorkspaceDirectionPattern::ImplementationChannel);
                observations.push(ev(
                    WorkspacePatternEvidenceSource::WorkspaceConcepts,
                    "implementation",
                    concept_roles.implementation.clone(),
                    Some(serde_json::json!(concept_roles.implementation.len())),
                ));
            }
            if concept_roles.representation.len() >= policy.support_min_concepts
                && two_sided(conversions, from, to)
                && conversion_pairs.len() >= policy.support_min_conversion_pairs
            {
                patterns.push(WorkspaceDirectionPattern::RepresentationProjection);
                observations.push(ev(
                    WorkspacePatternEvidenceSource::Boundary,
                    "conversion-pairs",
                    conversion_pairs.clone(),
                    Some(serde_json::json!(conversion_pairs.len())),
                ));
            }
            if concept_roles.usage.len() >= policy.support_min_concepts {
                patterns.push(WorkspaceDirectionPattern::RepeatedConsumption);
                observations.push(ev(
                    WorkspacePatternEvidenceSource::WorkspaceConcepts,
                    "usage",
                    concept_roles.usage.clone(),
                    Some(serde_json::json!(concept_roles.usage.len())),
                ));
            }
            if let Some(rev) = &reviews
                && rev.reviewed >= policy.support_min_reviewed_concepts
            {
                let contested = rev.dominated_baselines.len();
                let preserved = rev.preserved.len();
                if contested >= policy.support_min_reviewed_concepts && preserved == 0 {
                    patterns.push(WorkspaceDirectionPattern::RepeatedExternalization);
                } else if preserved >= policy.support_min_reviewed_concepts && contested == 0 {
                    patterns.push(WorkspaceDirectionPattern::StableResponsibilitySplit);
                } else if contested > 0 && preserved > 0 {
                    patterns.push(WorkspaceDirectionPattern::Mixed);
                }
                let mut entities = rev.dominated_baselines.clone();
                entities.extend(rev.preserved.iter().cloned());
                observations.push(ev(
                    WorkspacePatternEvidenceSource::V8Review,
                    "dispositions",
                    entities,
                    Some(serde_json::json!(rev.reviewed)),
                ));
            }

            let edge = context.direct_edge(from, to);
            if let Some(e) = &edge {
                observations.push(ev(
                    WorkspacePatternEvidenceSource::WorkspaceGraph,
                    "dependency-edge",
                    vec![e.clone()],
                    None,
                ));
            }
            let (coupling_ids, coupling_concepts, co_change_commits) = match couplings {
                Some(c) => {
                    let ids: Vec<String> = c.ids.keys().cloned().collect();
                    let commits: usize = c.ids.values().sum();
                    if !ids.is_empty() {
                        observations.push(ev(
                            WorkspacePatternEvidenceSource::Evolution,
                            "cross-package-couplings",
                            ids.clone(),
                            Some(serde_json::json!(ids.len())),
                        ));
                    }
                    (ids, c.concepts.iter().cloned().collect(), commits)
                }
                None => (Vec::new(), Vec::new(), 0),
            };

            let support = support_of(
                all.clone(),
                [from.to_owned(), to.to_owned()],
                edge.clone(),
                observations,
            );
            let coverage = context.coverage_of([from, to]);
            let strength =
                context.strength_of(all.len(), policy.support_min_concepts, &support, coverage);

            Some(WorkspacePackagePairPattern {
                concept_count: all.len(),
                concept_roles,
                conversion_pairs,
                coverage,
                evolution: WorkspacePairEvolution {
                    co_change_commits,
                    concepts: coupling_concepts,
                    couplings: coupling_ids,
                },
                from: from.to_owned(),
                graph: WorkspacePairGraphInfo {
                    direct_edge: edge,
                    forward: first.dependency_path.forward,
                    from_layer: context.layer_of(from),
                    reverse: first.dependency_path.reverse,
                    to_layer: context.layer_of(to),
                    usage_only: first.dependency_path.usage_only,
                },
                id,
                patterns,
                reviews,
                strength,
                support,
                to: to.to_owned(),
            })
        })
        .collect()
}
