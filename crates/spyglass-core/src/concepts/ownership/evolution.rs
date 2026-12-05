use std::collections::{BTreeMap, BTreeSet};

use indexmap::{IndexMap, IndexSet};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::distribution::{CouplingContext, FileChangeCouplingPair};
use crate::concepts::index_pairs_by_file;
use crate::concepts::inventory::ConceptFamily;
use crate::ordering::js_locale_compare;

use super::types::{
    ConceptEvolutionCoupling, ConceptEvolutionEvidence, ConceptEvolutionHotspot,
    ConceptOwnershipPolicy, TemporalOwnershipInput,
};

pub(super) struct TemporalIndex<'a> {
    aggregators: &'a FxHashSet<String>,
    commits_by_file: Option<&'a FxHashMap<String, usize>>,
    hotspots: FxHashMap<&'a str, (usize, f64)>,
    pairs_by_file: FxHashMap<&'a str, Vec<&'a FileChangeCouplingPair>>,
    supporting_contexts: FxHashSet<CouplingContext>,
}

pub(super) fn index_temporal<'a>(
    input: &'a TemporalOwnershipInput,
    policy: &ConceptOwnershipPolicy,
) -> Option<TemporalIndex<'a>> {
    if !(input.change_coupling_available && input.hotspots_available) {
        return None;
    }
    let pairs_by_file = index_pairs_by_file(&input.file_pairs);
    let hotspots: FxHashMap<&str, (usize, f64)> = input
        .hotspots
        .iter()
        .map(|h| (h.file.as_str(), (h.commits, h.commit_percentile)))
        .collect();
    let supporting_contexts: FxHashSet<CouplingContext> = policy
        .evolution_center_coupling_contexts
        .iter()
        .copied()
        .collect();

    Some(TemporalIndex {
        aggregators: &input.aggregator_files,
        commits_by_file: input.churn_available.then_some(&input.commits_by_file),
        hotspots,
        pairs_by_file,
        supporting_contexts,
    })
}

fn ensure_row<'a, 'b>(
    rows: &'a mut BTreeMap<&'b str, ConceptEvolutionEvidence>,
    pkg: &'b str,
) -> &'a mut ConceptEvolutionEvidence {
    rows.entry(pkg).or_insert_with(|| ConceptEvolutionEvidence {
        changed_representation_files: 0,
        commits: 0,
        couplings: Vec::new(),
        hotspot_representations: 0,
        hotspots: Vec::new(),
        package: pkg.to_string(),
        strong_coupling_pairs: 0,
        support: 0,
        supporting_coupling_pairs: 0,
    })
}

pub(super) fn evolution_of(
    family: &ConceptFamily,
    index: &TemporalIndex<'_>,
) -> Vec<ConceptEvolutionEvidence> {
    let mut package_by_file: IndexMap<&str, &str> = IndexMap::new();
    let mut names_by_file: FxHashMap<&str, BTreeSet<&str>> = FxHashMap::default();

    package_by_file.insert(
        family.seed.declaration.file.as_str(),
        family.seed.declaration.package.as_str(),
    );
    names_by_file
        .entry(family.seed.declaration.file.as_str())
        .or_default()
        .insert(family.seed.name.as_str());

    for rep in &family.representations {
        package_by_file.insert(rep.file.as_str(), rep.package.as_str());
        names_by_file
            .entry(rep.file.as_str())
            .or_default()
            .insert(rep.name.as_str());
    }

    let mut rows: BTreeMap<&str, ConceptEvolutionEvidence> = BTreeMap::new();
    let mut commits_by_file: FxHashMap<&str, usize> = FxHashMap::default();
    let mut seen_pairs: FxHashSet<(&str, &str)> = FxHashSet::default();

    for (&file, &pkg) in &package_by_file {
        let _ = ensure_row(&mut rows, pkg);
        if let Some(churn_map) = index.commits_by_file
            && let Some(&churn) = churn_map.get(file)
        {
            ensure_row(&mut rows, pkg).changed_representation_files += 1;
            commits_by_file.insert(file, churn);
        }
        if let Some(&(commits, commit_percentile)) = index.hotspots.get(file) {
            let entry = ensure_row(&mut rows, pkg);
            entry.hotspot_representations += names_by_file.get(file).map_or(0, BTreeSet::len);
            entry.hotspots.push(ConceptEvolutionHotspot {
                file: file.to_string(),
                commits,
                commit_percentile,
            });
        }
        if let Some(pairs) = index.pairs_by_file.get(file) {
            for &pair in pairs {
                let pair_key = (pair.left.as_str(), pair.right.as_str());
                if seen_pairs.contains(&pair_key) {
                    continue;
                }
                if !(package_by_file.contains_key(pair.left.as_str())
                    && package_by_file.contains_key(pair.right.as_str()))
                {
                    continue;
                }
                seen_pairs.insert(pair_key);
                for (side, commits) in [
                    (pair.left.as_str(), pair.left_commits),
                    (pair.right.as_str(), pair.right_commits),
                ] {
                    commits_by_file
                        .entry(side)
                        .and_modify(|known| {
                            if commits > *known {
                                *known = commits;
                            }
                        })
                        .or_insert(commits);
                }
                let supporting = index.supporting_contexts.contains(&pair.context);
                let aggregator_mediated = index.aggregators.contains(pair.left.as_str())
                    || index.aggregators.contains(pair.right.as_str());

                let mut sides: IndexSet<&str> = IndexSet::new();
                sides.insert(pair.left.as_str());
                sides.insert(pair.right.as_str());

                for side in sides {
                    let Some(&own) = package_by_file.get(side) else {
                        continue;
                    };
                    if side == pair.right.as_str()
                        && package_by_file.get(pair.left.as_str()).copied() == Some(own)
                    {
                        continue;
                    }
                    let partner = if side == pair.left.as_str() {
                        pair.right.as_str()
                    } else {
                        pair.left.as_str()
                    };
                    let partner_pkg = package_by_file.get(partner).copied().unwrap_or(own);
                    let side_row = ensure_row(&mut rows, own);
                    side_row.strong_coupling_pairs += 1;
                    if supporting {
                        side_row.supporting_coupling_pairs += 1;
                    }
                    side_row.couplings.push(ConceptEvolutionCoupling {
                        aggregator_mediated,
                        co_change_commits: pair.co_change_commits,
                        conditional: if side == pair.left.as_str() {
                            pair.left_conditional
                        } else {
                            pair.right_conditional
                        },
                        context: pair.context,
                        file: side.to_string(),
                        jaccard: pair.jaccard,
                        partner_conditional: if side == pair.left.as_str() {
                            pair.right_conditional
                        } else {
                            pair.left_conditional
                        },
                        partner_file: partner.to_string(),
                        partner_package: partner_pkg.to_string(),
                        static_path: pair.static_path,
                    });
                }
            }
        }
    }

    for (file, commits) in commits_by_file {
        if let Some(&pkg) = package_by_file.get(file) {
            ensure_row(&mut rows, pkg).commits += commits;
        }
    }

    let mut out: Vec<ConceptEvolutionEvidence> = rows
        .into_values()
        .map(|mut entry| {
            entry.couplings.sort_by(|a, b| {
                b.co_change_commits
                    .cmp(&a.co_change_commits)
                    .then_with(|| b.conditional.total_cmp(&a.conditional))
                    .then_with(|| js_locale_compare(&a.file, &b.file))
                    .then_with(|| js_locale_compare(&a.partner_file, &b.partner_file))
            });
            entry
                .hotspots
                .sort_by(|a, b| js_locale_compare(&a.file, &b.file));
            entry.support = entry.changed_representation_files
                + entry.hotspot_representations
                + entry.supporting_coupling_pairs;
            entry
        })
        .collect();

    out.sort_by(|a, b| {
        b.support
            .cmp(&a.support)
            .then_with(|| js_locale_compare(&a.package, &b.package))
    });
    out
}
