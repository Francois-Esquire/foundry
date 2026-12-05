use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};

use crate::hash::sha256_prefix12;
use crate::ordering::js_locale_compare;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResponsibilityRegionInput {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResponsibilityEdgeInput {
    pub from: String,
    pub to: String,
    pub module_edges: usize,
    pub symbol_flow: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityGroup {
    pub id: String,
    pub anchor: String,
    pub anchor_weight: f64,
    pub label: String,
    pub responsibilities: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct ResponsibilityGroupsResult {
    pub groups: Vec<ResponsibilityGroup>,
    pub independent: Vec<String>,
}

#[must_use]
pub fn responsibility_affinity(module_edges: usize, symbol_flow: usize) -> f64 {
    (module_edges as f64).ln_1p() + (symbol_flow as f64).ln_1p()
}

struct ActiveCluster {
    members: Vec<usize>,
    strength: f64,
}

#[must_use]
pub fn group_responsibilities(
    regions_in: &[ResponsibilityRegionInput],
    relationships_in: &[ResponsibilityEdgeInput],
    epsilon: f64,
) -> ResponsibilityGroupsResult {
    let mut regions: Vec<&ResponsibilityRegionInput> = regions_in.iter().collect();
    regions.sort_by(|a, b| js_locale_compare(&a.id, &b.id));
    let count = regions.len();
    if count == 0 {
        return ResponsibilityGroupsResult::default();
    }

    let indices: FxHashMap<&str, usize> = regions
        .iter()
        .enumerate()
        .map(|(idx, r)| (r.id.as_str(), idx))
        .collect();

    let mut rels: Vec<&ResponsibilityEdgeInput> = relationships_in.iter().collect();
    rels.sort_by(|a, b| {
        js_locale_compare(&a.from, &b.from).then_with(|| js_locale_compare(&a.to, &b.to))
    });

    let mut usable_edges: Vec<(usize, usize, f64)> = Vec::new();
    let mut total = 0.0_f64;
    for edge in rels {
        let (Some(&from), Some(&to)) = (
            indices.get(edge.from.as_str()),
            indices.get(edge.to.as_str()),
        ) else {
            continue;
        };
        if from == to {
            continue;
        }
        let weight = responsibility_affinity(edge.module_edges, edge.symbol_flow);
        if weight <= 0.0 {
            continue;
        }
        usable_edges.push((from, to, weight));
        total += weight;
    }

    if usable_edges.is_empty() || total <= 0.0 {
        let mut independent: Vec<String> = regions.iter().map(|r| r.id.clone()).collect();
        independent.sort();
        return ResponsibilityGroupsResult {
            groups: Vec::new(),
            independent,
        };
    }

    let mut weights = vec![0.0_f64; count * count];
    let mut active: Vec<(usize, ActiveCluster)> = (0..count)
        .map(|idx| {
            (
                idx,
                ActiveCluster {
                    members: vec![idx],
                    strength: 0.0,
                },
            )
        })
        .collect();

    for (from, to, weight) in usable_edges {
        weights[from * count + to] += weight;
        weights[to * count + from] += weight;
        active[from].1.strength += weight;
        active[to].1.strength += weight;
    }

    let original_weights = weights.clone();

    loop {
        let mut best: Option<(usize, usize)> = None;
        let mut best_gain = epsilon;
        for (left_pos, &(a, ref left)) in active.iter().enumerate() {
            for (offset, &(b, ref right)) in active[left_pos + 1..].iter().enumerate() {
                let right_pos = left_pos + 1 + offset;
                let crossing = weights[a * count + b];
                if crossing == 0.0 {
                    continue;
                }
                let gain =
                    (crossing / total) - (left.strength * right.strength) / (2.0 * total * total);
                if gain > best_gain {
                    best_gain = gain;
                    best = Some((left_pos, right_pos));
                }
            }
        }
        let Some((left_pos, right_pos)) = best else {
            break;
        };
        let (b_id, right_cluster) = active.remove(right_pos);
        let (a_id, ref mut left_cluster) = active[left_pos];
        left_cluster.members.extend(right_cluster.members);
        left_cluster.strength += right_cluster.strength;

        for &(key, _) in &active {
            let merged_weight = weights[a_id * count + key] + weights[b_id * count + key];
            weights[a_id * count + key] = merged_weight;
            weights[key * count + a_id] = merged_weight;
        }
    }

    let mut groups = Vec::new();
    let mut independent = Vec::new();
    for (_, cluster) in active {
        if cluster.members.len() == 1 {
            independent.push(regions[cluster.members[0]].id.clone());
            continue;
        }
        let mut member_ids: Vec<String> = cluster
            .members
            .iter()
            .map(|&idx| regions[idx].id.clone())
            .collect();
        member_ids.sort_by(|a, b| js_locale_compare(a, b));

        let mut ranked: Vec<(usize, f64)> = cluster
            .members
            .iter()
            .map(|&idx| {
                let w: f64 = cluster
                    .members
                    .iter()
                    .map(|&other| original_weights[idx * count + other])
                    .sum();
                (idx, w)
            })
            .collect();
        ranked.sort_by(|a, b| {
            b.1.total_cmp(&a.1)
                .then_with(|| js_locale_compare(&regions[a.0].id, &regions[b.0].id))
        });

        let (anchor_idx, anchor_weight) = ranked[0];
        let anchor_region = regions[anchor_idx];
        let id = format!(
            "responsibility-group:{}",
            sha256_prefix12(member_ids.join("\n").as_bytes())
        );
        groups.push(ResponsibilityGroup {
            id,
            anchor: anchor_region.id.clone(),
            anchor_weight,
            label: anchor_region.label.clone(),
            responsibilities: member_ids,
        });
    }
    independent.sort();
    ResponsibilityGroupsResult {
        groups,
        independent,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_strongly_connected_responsibilities_and_hashes_id() {
        let regions = vec![
            ResponsibilityRegionInput {
                id: "responsibility:aaaa".into(),
                label: "auth".into(),
            },
            ResponsibilityRegionInput {
                id: "responsibility:bbbb".into(),
                label: "session".into(),
            },
            ResponsibilityRegionInput {
                id: "responsibility:cccc".into(),
                label: "billing".into(),
            },
            ResponsibilityRegionInput {
                id: "responsibility:dddd".into(),
                label: "invoices".into(),
            },
        ];
        let edges = vec![
            ResponsibilityEdgeInput {
                from: "responsibility:aaaa".into(),
                to: "responsibility:bbbb".into(),
                module_edges: 5,
                symbol_flow: 8,
            },
            ResponsibilityEdgeInput {
                from: "responsibility:cccc".into(),
                to: "responsibility:dddd".into(),
                module_edges: 4,
                symbol_flow: 6,
            },
        ];
        let result = group_responsibilities(&regions, &edges, 1e-12);
        assert_eq!(result.groups.len(), 2);
        assert!(result.independent.is_empty());
        assert!(result.groups[0].id.starts_with("responsibility-group:"));
    }

    #[test]
    fn uses_locale_order_for_anchor_and_members_and_short_circuits_empty_edges() {
        let regions = vec![
            ResponsibilityRegionInput {
                id: "Z.ts".into(),
                label: "zeta".into(),
            },
            ResponsibilityRegionInput {
                id: "a.ts".into(),
                label: "alpha".into(),
            },
        ];
        let empty = group_responsibilities(&regions, &[], 1e-12);
        assert!(empty.groups.is_empty());
        assert_eq!(empty.independent, vec!["Z.ts", "a.ts"]);

        let edges = vec![ResponsibilityEdgeInput {
            from: "Z.ts".into(),
            to: "a.ts".into(),
            module_edges: 2,
            symbol_flow: 2,
        }];
        let grouped = group_responsibilities(&regions, &edges, 1e-12);
        assert_eq!(grouped.groups.len(), 1);
        assert_eq!(grouped.groups[0].anchor, "a.ts");
        assert_eq!(grouped.groups[0].responsibilities, vec!["a.ts", "Z.ts"]);
    }
}
