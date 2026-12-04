use std::collections::BTreeMap;

use crate::concepts::recentering::RecenteringScenarioKind;
use crate::ordering::sorted_unique;
use crate::workspace::concepts::{
    WorkspaceConceptFamilyTopology, WorkspaceConceptPackageRole, WorkspaceConceptPlacement,
    WorkspaceConceptPropagation, WorkspaceConceptShape,
};

use super::context::{
    Context, ReviewFact, conversion_sides, ev, review_context_of, reviews_for, support_of,
};
use super::types::{
    WorkspaceConceptPattern, WorkspaceConceptPatternKind, WorkspacePatternEvidence,
    WorkspacePatternEvidenceSource, WorkspaceReviewContext,
};

#[derive(Default)]
pub(super) struct ConceptCandidates {
    pub(super) cross_layer: Vec<usize>,
    pub(super) externalization: Vec<usize>,
    pub(super) parallel: Vec<usize>,
    pub(super) primitive: Vec<usize>,
    pub(super) projection: Vec<usize>,
}

struct ConceptPatternSpec {
    id: String,
    kind: WorkspaceConceptPatternKind,
    concepts: Vec<String>,
    packages: Vec<String>,
    structure: BTreeMap<String, serde_json::Value>,
    reviews: Option<WorkspaceReviewContext>,
    observations: Vec<WorkspacePatternEvidence>,
    count: usize,
    minimum: usize,
}

fn build_concept_pattern(
    context: &Context<'_>,
    spec: ConceptPatternSpec,
) -> WorkspaceConceptPattern {
    let concepts = sorted_unique(spec.concepts);
    let packages = sorted_unique(spec.packages);
    let support = support_of(
        concepts.clone(),
        packages.clone(),
        Vec::<String>::new(),
        spec.observations,
    );
    let coverage = context.coverage_of(packages.iter().map(String::as_str));
    let strength = context.strength_of(spec.count, spec.minimum, &support, coverage);
    WorkspaceConceptPattern {
        concepts,
        coverage,
        id: spec.id,
        kind: spec.kind,
        packages,
        reviews: spec.reviews,
        strength,
        structure: spec.structure,
        support,
    }
}

fn parallel_contract_patterns(
    context: &Context<'_>,
    candidates: &mut Vec<usize>,
    out: &mut Vec<WorkspaceConceptPattern>,
) {
    let policy = context.policy;
    let mut parallel_groups: BTreeMap<String, Vec<&WorkspaceConceptFamilyTopology>> =
        BTreeMap::new();
    for fam in &context.concepts.families {
        if fam.implementation_packages.len() < 2 {
            continue;
        }
        let key = fam
            .implementation_packages
            .iter()
            .filter(|p| p.as_str() != fam.contract_package.as_str())
            .cloned()
            .collect::<Vec<_>>()
            .join("|");
        parallel_groups.entry(key).or_default().push(fam);
    }
    for (key, list) in parallel_groups {
        candidates.push(list.len());
        if list.len() < policy.support_min_concepts {
            continue;
        }
        let external: Vec<String> = if key.is_empty() {
            Vec::new()
        } else {
            key.split('|').map(str::to_owned).collect()
        };
        let contracts = sorted_unique(list.iter().map(|f| f.contract_package.clone()));
        let mut obs = vec![
            ev(
                WorkspacePatternEvidenceSource::WorkspaceConcepts,
                "contract-families",
                list.iter().map(|f| f.concept.clone()).collect(),
                Some(serde_json::json!(list.len())),
            ),
            ev(
                WorkspacePatternEvidenceSource::WorkspaceGraph,
                "implementation-paths",
                sorted_unique(list.iter().flat_map(|f| {
                    f.paths
                        .iter()
                        .map(|p| format!("{}:{}", p.package, p.relation.as_str()))
                })),
                None,
            ),
        ];
        if list.iter().any(|f| !f.couplings.is_empty()) {
            obs.push(ev(
                WorkspacePatternEvidenceSource::Evolution,
                "family-couplings",
                sorted_unique(list.iter().flat_map(|f| f.couplings.iter().cloned())),
                None,
            ));
        }
        let mut structure = BTreeMap::new();
        structure.insert("contractPackages".to_owned(), serde_json::json!(contracts));
        structure.insert(
            "externalImplementationPackages".to_owned(),
            serde_json::json!(external),
        );
        structure.insert("families".to_owned(), serde_json::json!(list.len()));
        structure.insert(
            "localImplementation".to_owned(),
            serde_json::json!(
                list.iter()
                    .all(|f| f.implementation_packages.contains(&f.contract_package))
            ),
        );
        let concept_ids: Vec<String> = list.iter().map(|f| f.concept.clone()).collect();
        let reviews = reviews_for(context, concept_ids.clone(), |_| true);
        let mut pkgs = contracts;
        pkgs.extend(external);
        out.push(build_concept_pattern(
            context,
            ConceptPatternSpec {
                id: format!("parallel-contract-implementations:{key}"),
                kind: WorkspaceConceptPatternKind::ParallelContractImplementations,
                concepts: concept_ids,
                packages: pkgs,
                structure,
                reviews,
                observations: obs,
                count: list.len(),
                minimum: policy.support_min_concepts,
            },
        ));
    }
}

fn conversion_projection_patterns(
    context: &Context<'_>,
    candidates: &mut Vec<usize>,
    out: &mut Vec<WorkspaceConceptPattern>,
) {
    let policy = context.policy;
    let mut entries: Vec<(&String, &Vec<super::context::ConversionPair>)> =
        context.conversions.iter().collect();
    entries.sort_by(|a, b| a.0.cmp(b.0));
    for (key, pairs) in entries {
        let (a, b) = key.split_once('|').unwrap_or(("", ""));
        let (side_a, side_b) = conversion_sides(pairs, a, b);
        let qualifies = side_a.len() >= 2 && side_b.len() >= 2;
        candidates.push(if qualifies { pairs.len() } else { 0 });
        if !qualifies || pairs.len() < policy.support_min_conversion_pairs {
            continue;
        }
        let converters = sorted_unique(
            pairs
                .iter()
                .flat_map(|p| p.converter_packages.iter().cloned()),
        );
        let mut obs = vec![ev(
            WorkspacePatternEvidenceSource::Boundary,
            "conversion-pairs",
            pairs.iter().map(|p| p.id.clone()).collect(),
            Some(serde_json::json!(pairs.len())),
        )];
        if let Some(edge) = context.direct_edge(a, b) {
            obs.push(ev(
                WorkspacePatternEvidenceSource::WorkspaceGraph,
                "dependency-edge",
                vec![edge],
                None,
            ));
        }
        if let Some(c) = context.pair_couplings(a, b)
            && !c.ids.is_empty()
        {
            let cids: Vec<String> = c.ids.keys().cloned().collect();
            obs.push(ev(
                WorkspacePatternEvidenceSource::Evolution,
                "cross-package-couplings",
                cids.clone(),
                Some(serde_json::json!(cids.len())),
            ));
        }
        let mut structure = BTreeMap::new();
        structure.insert(
            "bidirectionalPairs".to_owned(),
            serde_json::json!(pairs.iter().filter(|p| p.bidirectional).count()),
        );
        structure.insert(
            "converterPackages".to_owned(),
            serde_json::json!(converters),
        );
        structure.insert("leftConcepts".to_owned(), serde_json::json!(side_a.len()));
        structure.insert("packages".to_owned(), serde_json::json!([a, b]));
        structure.insert("pairs".to_owned(), serde_json::json!(pairs.len()));
        structure.insert("rightConcepts".to_owned(), serde_json::json!(side_b.len()));
        let mut concepts = side_a;
        concepts.extend(side_b);
        let mut pkgs = vec![a.to_owned(), b.to_owned()];
        pkgs.extend(converters);
        out.push(build_concept_pattern(
            context,
            ConceptPatternSpec {
                id: format!("cross-package-conversion-projection:{key}"),
                kind: WorkspaceConceptPatternKind::CrossPackageConversionProjection,
                concepts,
                packages: pkgs,
                structure,
                reviews: None,
                observations: obs,
                count: pairs.len(),
                minimum: policy.support_min_conversion_pairs,
            },
        ));
    }
}

fn shared_primitive_patterns(
    context: &Context<'_>,
    candidates: &mut Vec<usize>,
    out: &mut Vec<WorkspaceConceptPattern>,
) {
    let policy = context.policy;
    let mut prim_groups: BTreeMap<&str, Vec<&WorkspaceConceptPlacement>> = BTreeMap::new();
    for &p in &context.authoritative {
        if !p.presence.behavior_packages.is_empty()
            || !p.presence.implementation_packages.is_empty()
            || p.propagation != WorkspaceConceptPropagation::Upstream
        {
            continue;
        }
        let foreign_users = p
            .presence
            .roles
            .iter()
            .filter(|r| {
                r.package != p.presence.declared_package
                    && r.roles.contains(&WorkspaceConceptPackageRole::Uses)
            })
            .count();
        if foreign_users >= 2 {
            prim_groups
                .entry(p.presence.declared_package.as_str())
                .or_default()
                .push(p);
        }
    }
    for (pkg, list) in prim_groups {
        candidates.push(list.len());
        if list.len() < policy.support_min_concepts {
            continue;
        }
        let consumers = sorted_unique(list.iter().flat_map(|p| {
            p.presence
                .roles
                .iter()
                .filter(|r| {
                    r.package != pkg && r.roles.contains(&WorkspaceConceptPackageRole::Uses)
                })
                .map(|r| r.package.clone())
        }));
        let concept_ids: Vec<String> = list.iter().map(|p| p.concept.id.clone()).collect();
        let obs = vec![
            ev(
                WorkspacePatternEvidenceSource::WorkspaceConcepts,
                "behavior-light-upstream",
                concept_ids.clone(),
                Some(serde_json::json!(list.len())),
            ),
            ev(
                WorkspacePatternEvidenceSource::WorkspaceGraph,
                "consumer-packages",
                consumers.clone(),
                Some(serde_json::json!(consumers.len())),
            ),
        ];
        let mut structure = BTreeMap::new();
        structure.insert("consumerPackages".to_owned(), serde_json::json!(consumers));
        structure.insert("declaredPackage".to_owned(), serde_json::json!(pkg));
        structure.insert(
            "layer".to_owned(),
            serde_json::json!(context.layer_of(pkg).map_or(-1_i64, |l| l as i64)),
        );
        let mut pkgs = vec![pkg.to_owned()];
        pkgs.extend(consumers);
        out.push(build_concept_pattern(
            context,
            ConceptPatternSpec {
                id: format!("shared-semantic-primitive:{pkg}"),
                kind: WorkspaceConceptPatternKind::SharedSemanticPrimitive,
                concepts: concept_ids,
                packages: pkgs,
                structure,
                reviews: None,
                observations: obs,
                count: list.len(),
                minimum: policy.support_min_concepts,
            },
        ));
    }
}

fn cross_layer_patterns(
    context: &Context<'_>,
    candidates: &mut Vec<usize>,
    out: &mut Vec<WorkspaceConceptPattern>,
) {
    let policy = context.policy;
    let mut cl_groups: BTreeMap<&str, Vec<&WorkspaceConceptPlacement>> = BTreeMap::new();
    for &p in &context.authoritative {
        if p.shapes.contains(&WorkspaceConceptShape::CrossLayer) {
            cl_groups
                .entry(p.presence.declared_package.as_str())
                .or_default()
                .push(p);
        }
    }
    for (pkg, list) in cl_groups {
        candidates.push(list.len());
        if list.len() < policy.support_min_concepts {
            continue;
        }
        let responsibility = sorted_unique(list.iter().flat_map(|p| {
            p.presence
                .behavior_packages
                .iter()
                .chain(p.presence.implementation_packages.iter())
                .filter(|r| r.as_str() != pkg)
                .cloned()
        }));
        let concept_ids: Vec<String> = list.iter().map(|p| p.concept.id.clone()).collect();
        let obs = vec![
            ev(
                WorkspacePatternEvidenceSource::WorkspaceConcepts,
                "cross-layer",
                concept_ids.clone(),
                Some(serde_json::json!(list.len())),
            ),
            ev(
                WorkspacePatternEvidenceSource::WorkspaceGraph,
                "responsibility-packages",
                responsibility.clone(),
                Some(serde_json::json!(responsibility.len())),
            ),
        ];
        let max_span = list
            .iter()
            .filter_map(|p| p.span.responsibility_layer_span)
            .max()
            .unwrap_or(0);
        let mut structure = BTreeMap::new();
        structure.insert("declaredPackage".to_owned(), serde_json::json!(pkg));
        structure.insert(
            "maxResponsibilityLayerSpan".to_owned(),
            serde_json::json!(max_span),
        );
        structure.insert(
            "responsibilityPackages".to_owned(),
            serde_json::json!(responsibility),
        );
        let reviews = reviews_for(context, concept_ids.clone(), |_| true);
        let mut pkgs = vec![pkg.to_owned()];
        pkgs.extend(responsibility);
        out.push(build_concept_pattern(
            context,
            ConceptPatternSpec {
                id: format!("cross-layer-contract:{pkg}"),
                kind: WorkspaceConceptPatternKind::CrossLayerContract,
                concepts: concept_ids,
                packages: pkgs,
                structure,
                reviews,
                observations: obs,
                count: list.len(),
                minimum: policy.support_min_concepts,
            },
        ));
    }
}

fn behavior_externalization_patterns(
    context: &Context<'_>,
    candidates: &mut Vec<usize>,
    out: &mut Vec<WorkspaceConceptPattern>,
) {
    let policy = context.policy;
    let mut ext_groups: BTreeMap<&str, Vec<&ReviewFact>> = BTreeMap::new();
    for fact in &context.reviews.facts {
        if fact.dominated_baseline
            && fact
                .dominating_kinds
                .contains(&RecenteringScenarioKind::RehomeBehavior)
            && let Some(center) = fact.gravity_center.as_deref()
        {
            ext_groups.entry(center).or_default().push(fact);
        }
    }
    for (center, list) in ext_groups {
        candidates.push(list.len());
        if list.len() < policy.support_min_reviewed_concepts {
            continue;
        }
        let semantic = sorted_unique(list.iter().map(|f| f.declared.clone()));
        let ids: Vec<String> = list.iter().map(|f| f.concept_id.clone()).collect();
        let center_roles = sorted_unique(ids.iter().flat_map(|id| {
            context
                .placements
                .get(id.as_str())
                .and_then(|p| p.presence.roles.iter().find(|r| r.package == center))
                .map(|r| {
                    r.roles
                        .iter()
                        .map(|role| role.as_str().to_owned())
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
        }));
        let obs = vec![
            ev(
                WorkspacePatternEvidenceSource::V8Review,
                "dominated-baselines",
                ids.clone(),
                Some(serde_json::json!(ids.len())),
            ),
            ev(
                WorkspacePatternEvidenceSource::WorkspaceConcepts,
                "gravity-center-roles",
                center_roles,
                None,
            ),
        ];
        let mut structure = BTreeMap::new();
        structure.insert(
            "dominatingKind".to_owned(),
            serde_json::json!("rehome-behavior"),
        );
        structure.insert("gravityCenter".to_owned(), serde_json::json!(center));
        structure.insert("semanticPackages".to_owned(), serde_json::json!(semantic));
        let reviews = review_context_of(&list);
        let mut pkgs = vec![center.to_owned()];
        pkgs.extend(semantic);
        out.push(build_concept_pattern(
            context,
            ConceptPatternSpec {
                id: format!("repeated-behavior-externalization:{center}"),
                kind: WorkspaceConceptPatternKind::RepeatedBehaviorExternalization,
                concepts: ids,
                packages: pkgs,
                structure,
                reviews,
                observations: obs,
                count: list.len(),
                minimum: policy.support_min_reviewed_concepts,
            },
        ));
    }
}

pub(super) fn concept_patterns_of(
    context: &Context<'_>,
    candidates: &mut ConceptCandidates,
) -> Vec<WorkspaceConceptPattern> {
    let mut out = Vec::new();
    parallel_contract_patterns(context, &mut candidates.parallel, &mut out);
    conversion_projection_patterns(context, &mut candidates.projection, &mut out);
    shared_primitive_patterns(context, &mut candidates.primitive, &mut out);
    cross_layer_patterns(context, &mut candidates.cross_layer, &mut out);
    behavior_externalization_patterns(context, &mut candidates.externalization, &mut out);
    out
}
