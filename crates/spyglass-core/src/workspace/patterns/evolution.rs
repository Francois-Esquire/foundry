use rustc_hash::{FxHashMap, FxHashSet};

use crate::ordering::sorted_unique;
use crate::workspace::pair_id;

use super::context::{Context, ev, support_of};
use super::types::{
    WorkspaceEvolutionaryPattern, WorkspaceEvolutionaryPatternKind, WorkspacePatternEvidenceSource,
};

pub(super) fn evolutionary_patterns_of(
    context: &Context<'_>,
    candidates: &mut Vec<usize>,
) -> Vec<WorkspaceEvolutionaryPattern> {
    let policy = context.policy;
    let mut direction_concepts: FxHashMap<String, FxHashSet<&str>> = FxHashMap::default();
    for dir in &context.concepts.directions {
        let key = pair_id(&dir.from, &dir.to);
        let set = direction_concepts.entry(key).or_default();
        for id in &dir.concepts {
            set.insert(id.as_str());
        }
    }

    let mut out = Vec::new();
    for (key, couplings) in &context.couplings {
        let (a, b) = key.split_once('|').unwrap_or(("", ""));
        let ids: Vec<String> = couplings.ids.keys().cloned().collect();
        candidates.push(ids.len());
        if ids.len() < policy.support_min_couplings {
            continue;
        }
        let concepts: Vec<String> = couplings.concepts.iter().cloned().collect();
        let mut kinds = vec![WorkspaceEvolutionaryPatternKind::RepeatedCrossBoundaryChange];
        let mut observations = vec![ev(
            WorkspacePatternEvidenceSource::Evolution,
            "cross-package-couplings",
            ids.clone(),
            Some(serde_json::json!(ids.len())),
        )];

        let implemented: Vec<String> = concepts
            .iter()
            .filter(|id| {
                let Some(p) = context.placements.get(id.as_str()) else {
                    return false;
                };
                let declared = p.presence.declared_package.as_str();
                let other = if declared == a {
                    Some(b)
                } else if declared == b {
                    Some(a)
                } else {
                    None
                };
                other.is_some_and(|o| p.presence.implementation_packages.iter().any(|ip| ip == o))
            })
            .cloned()
            .collect();
        if !implemented.is_empty() {
            let impl_couplings = sorted_unique(implemented.iter().flat_map(|id| {
                context
                    .placements
                    .get(id.as_str())
                    .and_then(|p| p.evolution.as_ref())
                    .map(|e| {
                        e.strong_member_couplings
                            .iter()
                            .filter(|c| couplings.ids.contains_key(&c.id))
                            .map(|c| c.id.clone())
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default()
            }));
            if impl_couplings.len() >= policy.support_min_couplings {
                kinds.push(WorkspaceEvolutionaryPatternKind::ImplementationCochange);
                observations.push(ev(
                    WorkspacePatternEvidenceSource::WorkspaceConcepts,
                    "implemented-across-pair",
                    implemented.clone(),
                    Some(serde_json::json!(implemented.len())),
                ));
            }
        }

        if let Some(conversions) = context.conversions.get(key)
            && !conversions.is_empty()
        {
            let projected: FxHashSet<&str> = conversions
                .iter()
                .flat_map(|c| [c.left.as_str(), c.right.as_str()])
                .collect();
            let rep_couplings = sorted_unique(
                concepts
                    .iter()
                    .filter(|id| projected.contains(id.as_str()))
                    .flat_map(|id| {
                        context
                            .placements
                            .get(id.as_str())
                            .and_then(|p| p.evolution.as_ref())
                            .map(|e| {
                                e.strong_member_couplings
                                    .iter()
                                    .filter(|c| couplings.ids.contains_key(&c.id))
                                    .map(|c| c.id.clone())
                                    .collect::<Vec<_>>()
                            })
                            .unwrap_or_default()
                    }),
            );
            if rep_couplings.len() >= policy.support_min_couplings {
                kinds.push(WorkspaceEvolutionaryPatternKind::RepresentationCochange);
                observations.push(ev(
                    WorkspacePatternEvidenceSource::Boundary,
                    "conversion-pairs",
                    conversions.iter().map(|c| c.id.clone()).collect(),
                    Some(serde_json::json!(conversions.len())),
                ));
            }
        }

        let edge = context.direct_edge(a, b);
        let directed = direction_concepts.get(key).map_or(0, FxHashSet::len);
        if let Some(e) = &edge
            && directed >= policy.support_min_concepts
        {
            kinds.push(WorkspaceEvolutionaryPatternKind::StaticTemporalAlignment);
            observations.push(ev(
                WorkspacePatternEvidenceSource::WorkspaceGraph,
                "dependency-edge",
                vec![e.clone()],
                None,
            ));
            observations.push(ev(
                WorkspacePatternEvidenceSource::WorkspaceConcepts,
                "semantic-directions",
                vec![key.clone()],
                Some(serde_json::json!(directed)),
            ));
        }
        if couplings.with_path.is_empty() {
            kinds.push(WorkspaceEvolutionaryPatternKind::StaticTemporalTension);
            observations.push(ev(
                WorkspacePatternEvidenceSource::WorkspaceGraph,
                "no-static-path",
                vec![key.clone()],
                None,
            ));
        }

        let support = support_of(
            concepts.clone(),
            [a.to_owned(), b.to_owned()],
            edge,
            observations,
        );
        let coverage = context.coverage_of([a, b]);
        let strength =
            context.strength_of(ids.len(), policy.support_min_couplings, &support, coverage);
        out.push(WorkspaceEvolutionaryPattern {
            boundaries: support.boundaries.clone(),
            co_change_commits: couplings.ids.values().sum(),
            concepts,
            couplings: ids,
            coverage,
            id: key.clone(),
            kinds,
            packages: vec![a.to_owned(), b.to_owned()],
            strength,
            support,
        });
    }
    out
}
