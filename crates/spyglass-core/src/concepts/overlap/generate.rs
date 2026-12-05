use indexmap::{IndexMap, IndexSet};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::distribution::FileChangeCouplingPair;
use crate::concepts::index_pairs_by_file;
use crate::concepts::inventory::{
    ConceptFamily, ConceptInventoryReport, ConceptRepresentationRelationship,
};
use crate::ordering::share;

use super::types::{
    ConceptConversion, ConceptIdentity, ConceptNameAffinity, ConceptOverlapPolicy,
    OverlapConversionInput, OverlapDeclarationInput, OverlapPairPlan, PairsGenerated,
    ProposedOverlapPair,
};

#[must_use]
pub fn name_tokens(name: &str) -> Vec<String> {
    let mut pass1 = String::with_capacity(name.len());
    let mut in_sep = false;
    for ch in name.chars() {
        if ch == '_' || ch == '-' {
            if !in_sep {
                pass1.push(' ');
                in_sep = true;
            }
        } else {
            in_sep = false;
            pass1.push(ch);
        }
    }

    let chars1: Vec<char> = pass1.chars().collect();
    let mut pass2 = String::with_capacity(pass1.len() + 8);
    for i in 0..chars1.len() {
        let ch = chars1[i];
        pass2.push(ch);
        if (ch.is_ascii_lowercase() || ch.is_ascii_digit())
            && chars1.get(i + 1).is_some_and(char::is_ascii_uppercase)
        {
            pass2.push(' ');
        }
    }

    let chars2: Vec<char> = pass2.chars().collect();
    let mut pass3 = String::with_capacity(pass2.len() + 8);
    let mut i = 0usize;
    while i < chars2.len() {
        if chars2[i].is_ascii_uppercase() {
            let start = i;
            while i < chars2.len() && chars2[i].is_ascii_uppercase() {
                i += 1;
            }
            let run_len = i - start;
            if run_len >= 2 && chars2.get(i).is_some_and(char::is_ascii_lowercase) {
                for &c in &chars2[start..i - 1] {
                    pass3.push(c);
                }
                pass3.push(' ');
                pass3.push(chars2[i - 1]);
            } else {
                for &c in &chars2[start..i] {
                    pass3.push(c);
                }
            }
        } else {
            pass3.push(chars2[i]);
            i += 1;
        }
    }

    pass3
        .to_lowercase()
        .split(' ')
        .filter(|token| !token.is_empty())
        .map(str::to_string)
        .collect()
}

fn key_tokens(name: &str, generic: &FxHashSet<&str>) -> Vec<String> {
    let mut seen = FxHashSet::default();
    let mut out = Vec::new();
    for token in name_tokens(name) {
        if !generic.contains(token.as_str()) && seen.insert(token.clone()) {
            out.push(token);
        }
    }
    out
}

pub(super) fn name_affinity_with_generic(
    left: &str,
    right: &str,
    generic: &FxHashSet<&str>,
) -> Option<ConceptNameAffinity> {
    let a = key_tokens(left, generic);
    let b: FxHashSet<String> = key_tokens(right, generic).into_iter().collect();

    let mut shared: Vec<String> = a
        .iter()
        .filter(|token| b.contains(token.as_str()))
        .cloned()
        .collect();
    shared.sort();
    if shared.is_empty() {
        return None;
    }
    let mut union: FxHashSet<&str> = a.iter().map(String::as_str).collect();
    for token in &b {
        union.insert(token.as_str());
    }
    Some(ConceptNameAffinity {
        jaccard: share(shared.len(), union.len()),
        shared_tokens: shared,
    })
}

#[must_use]
pub fn name_affinity(
    left: &str,
    right: &str,
    policy: &ConceptOverlapPolicy,
) -> Option<ConceptNameAffinity> {
    let generic: FxHashSet<&str> = policy.generic_tokens.iter().map(String::as_str).collect();
    name_affinity_with_generic(left, right, &generic)
}

#[must_use]
pub fn stable_property_name(name: &str) -> String {
    if let Some(rest) = name.strip_prefix("__@")
        && let Some(at_pos) = rest.find('@')
    {
        let suffix = &rest[at_pos + 1..];
        if at_pos >= 1 && !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()) {
            return name[..3 + at_pos].to_string();
        }
    }
    name.to_string()
}

fn family_direct_members(family: &ConceptFamily) -> FxHashSet<&str> {
    family
        .representations
        .iter()
        .filter(|rep| {
            matches!(
                rep.relationship,
                ConceptRepresentationRelationship::Implementation
                    | ConceptRepresentationRelationship::Extension
                    | ConceptRepresentationRelationship::Alias
            )
        })
        .map(|rep| rep.symbol_id.as_str())
        .collect()
}

#[must_use]
pub fn generate_overlap_pairs(
    target: &str,
    declarations: &[OverlapDeclarationInput],
    conversions: &[OverlapConversionInput],
    inventory: &ConceptInventoryReport,
    change_coupling: Option<&[FileChangeCouplingPair]>,
    policy: &ConceptOverlapPolicy,
) -> OverlapPairPlan {
    let generic: FxHashSet<&str> = policy.generic_tokens.iter().map(String::as_str).collect();
    let common: FxHashSet<&str> = policy
        .common_property_names
        .iter()
        .map(String::as_str)
        .collect();

    let mut decl_key_tokens: Vec<Vec<String>> = Vec::with_capacity(declarations.len());
    let mut by_key: FxHashMap<&str, usize> = FxHashMap::default();
    let mut by_file: FxHashMap<&str, Vec<usize>> = FxHashMap::default();
    let mut name_index: FxHashMap<String, Vec<usize>> = FxHashMap::default();
    let mut property_index: FxHashMap<&str, Vec<usize>> = FxHashMap::default();

    for (idx, decl) in declarations.iter().enumerate() {
        by_key.insert(decl.declaration_key.as_str(), idx);
        by_file.entry(decl.file.as_str()).or_default().push(idx);
        let tokens = key_tokens(&decl.name, &generic);
        for token in &tokens {
            name_index.entry(token.clone()).or_default().push(idx);
        }
        decl_key_tokens.push(tokens);
        let mut seen_props: FxHashSet<&str> = FxHashSet::default();
        for prop in &decl.syntax_properties {
            let prop_str = prop.as_str();
            if !common.contains(prop_str) && seen_props.insert(prop_str) {
                property_index.entry(prop_str).or_default().push(idx);
            }
        }
    }

    let mut conversion_index: FxHashMap<String, FxHashMap<String, Vec<ConceptConversion>>> =
        FxHashMap::default();
    let mut conversion_partners: FxHashMap<usize, IndexSet<usize>> = FxHashMap::default();

    for conv in conversions {
        let (Some(&from_idx), Some(&to_idx)) = (
            by_key.get(conv.from_key.as_str()),
            by_key.get(conv.to_key.as_str()),
        ) else {
            continue;
        };
        if from_idx == to_idx {
            continue;
        }
        let from_decl = &declarations[from_idx];
        let to_decl = &declarations[to_idx];
        if from_decl.seed_of_packages.is_empty() && to_decl.seed_of_packages.is_empty() {
            continue;
        }
        conversion_index
            .entry(from_decl.id.clone())
            .or_default()
            .entry(to_decl.id.clone())
            .or_default()
            .push(ConceptConversion {
                file: conv.file.clone(),
                from: from_decl.id.clone(),
                function: conv.function.clone(),
                to: to_decl.id.clone(),
            });
        conversion_partners
            .entry(from_idx)
            .or_default()
            .insert(to_idx);
        conversion_partners
            .entry(to_idx)
            .or_default()
            .insert(from_idx);
    }

    let coupling_by_file: FxHashMap<&str, Vec<&FileChangeCouplingPair>> =
        change_coupling.map_or_else(FxHashMap::default, index_pairs_by_file);

    let family_members_by_seed: FxHashMap<&str, FxHashSet<&str>> = inventory
        .families
        .iter()
        .map(|f| (f.seed.id.as_str(), family_direct_members(f)))
        .collect();

    let mut families_of_member: FxHashMap<&str, FxHashSet<&str>> = FxHashMap::default();
    for (&seed_id, members) in &family_members_by_seed {
        for &member in members {
            families_of_member
                .entry(member)
                .or_default()
                .insert(seed_id);
        }
    }

    let in_target = |idx: usize| -> bool {
        declarations[idx]
            .seed_of_packages
            .iter()
            .any(|pkg| pkg.as_str() == target)
    };

    let are_siblings = |a_id: &str, b_id: &str| -> bool {
        let (Some(left_fams), Some(right_fams)) =
            (families_of_member.get(a_id), families_of_member.get(b_id))
        else {
            return false;
        };
        left_fams.iter().any(|fam| right_fams.contains(fam))
    };

    let seeds: Vec<usize> = (0..declarations.len())
        .filter(|&idx| in_target(idx))
        .collect();

    let mut generated = PairsGenerated::default();
    let mut pairs: IndexMap<(String, String), (usize, usize)> = IndexMap::new();

    #[derive(Clone, Copy)]
    enum GenKind {
        Name,
        Property,
        Conversion,
        Temporal,
    }

    let mut propose = |left_idx: usize, right_idx: usize, kind: GenKind| {
        if left_idx == right_idx {
            return;
        }
        match kind {
            GenKind::Name => generated.name += 1,
            GenKind::Property => generated.property += 1,
            GenKind::Conversion => generated.conversion += 1,
            GenKind::Temporal => generated.temporal += 1,
        }
        let (a_idx, b_idx) =
            if in_target(right_idx) && declarations[right_idx].id < declarations[left_idx].id {
                (right_idx, left_idx)
            } else {
                (left_idx, right_idx)
            };
        let a_id = declarations[a_idx].id.as_str();
        let b_id = declarations[b_idx].id.as_str();
        let key = (a_id.to_string(), b_id.to_string());
        if pairs.contains_key(&key) {
            return;
        }
        let direct_a = family_members_by_seed
            .get(a_id)
            .is_some_and(|set| set.contains(b_id));
        let direct_b = family_members_by_seed
            .get(b_id)
            .is_some_and(|set| set.contains(a_id));
        if direct_a || direct_b || are_siblings(a_id, b_id) {
            return;
        }
        pairs.insert(key, (a_idx, b_idx));
    };

    for &seed_idx in &seeds {
        for token in &decl_key_tokens[seed_idx] {
            if let Some(bucket) = name_index.get(token)
                && bucket.len() <= policy.max_index_fanout
            {
                for &other_idx in bucket {
                    propose(seed_idx, other_idx, GenKind::Name);
                }
            }
        }

        let mut shared_counts: IndexMap<usize, usize> = IndexMap::new();
        let mut seen_seed_props: FxHashSet<&str> = FxHashSet::default();
        for prop in &declarations[seed_idx].syntax_properties {
            let prop_str = prop.as_str();
            if common.contains(prop_str) || !seen_seed_props.insert(prop_str) {
                continue;
            }
            if let Some(bucket) = property_index.get(prop_str)
                && bucket.len() <= policy.max_index_fanout
            {
                for &other_idx in bucket {
                    *shared_counts.entry(other_idx).or_insert(0) += 1;
                }
            }
        }
        for (other_idx, count) in shared_counts {
            if count >= policy.properties_min_shared {
                propose(seed_idx, other_idx, GenKind::Property);
            }
        }

        if let Some(partners) = conversion_partners.get(&seed_idx) {
            for &other_idx in partners {
                propose(seed_idx, other_idx, GenKind::Conversion);
            }
        }

        let seed_file = declarations[seed_idx].file.as_str();
        if let Some(couplings) = coupling_by_file.get(seed_file) {
            for pair in couplings {
                let other_file = if pair.left.as_str() == seed_file {
                    pair.right.as_str()
                } else {
                    pair.left.as_str()
                };
                if let Some(others) = by_file.get(other_file) {
                    for &other_idx in others {
                        propose(seed_idx, other_idx, GenKind::Temporal);
                    }
                }
            }
        }
    }

    generated.total = pairs.len();

    let identity_of = |idx: usize| -> ConceptIdentity {
        let decl = &declarations[idx];
        ConceptIdentity {
            file: decl.file.clone(),
            id: decl.id.clone(),
            in_target: in_target(idx),
            kind: decl.kind,
            name: decl.name.clone(),
            package: decl.package.clone(),
        }
    };

    let proposed: Vec<ProposedOverlapPair> = pairs
        .into_values()
        .map(|(a_idx, b_idx)| ProposedOverlapPair {
            left_key: declarations[a_idx].declaration_key.clone(),
            right_key: declarations[b_idx].declaration_key.clone(),
            left: identity_of(a_idx),
            right: identity_of(b_idx),
        })
        .collect();

    OverlapPairPlan {
        target: target.to_string(),
        indexed_declarations: declarations.len(),
        seeds: seeds.len(),
        pairs_generated: generated,
        pairs: proposed,
        conversion_index,
    }
}
