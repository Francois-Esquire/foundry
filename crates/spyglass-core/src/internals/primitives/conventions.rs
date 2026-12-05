use std::collections::BTreeMap;

use rustc_hash::FxHashMap;

use crate::config::policy::PrimitiveConventionsPolicy;
use crate::ordering::{js_locale_compare, sorted_unique_locale};

use super::types::{
    ArchitecturalRole, ArchitecturalRoleFinding, ArchitecturalScopeClass, ConventionBasenameCount,
    ConventionDimension, ConventionDimensionSummary, ConventionDimensionValue,
    ConventionExceptions, ConventionGroup, ConventionProvenance, ConventionScope, ConventionStatus,
    ConventionSupport, PlacementConvention,
};

pub(super) fn build_conventions(
    symbols: &[ArchitecturalRoleFinding],
    policy: &PrimitiveConventionsPolicy,
    top_conventions_limit: usize,
) -> (Vec<PlacementConvention>, Vec<ConventionGroup>) {
    let convention_symbols: Vec<&ArchitecturalRoleFinding> = symbols
        .iter()
        .filter(|s| {
            s.primary_role != ArchitecturalRole::Unknown
                && matches!(
                    s.scope,
                    ArchitecturalScopeClass::ResponsibilityLocal
                        | ArchitecturalScopeClass::CrossResponsibility
                        | ArchitecturalScopeClass::PackageWide
                )
        })
        .collect();

    let mut group_map: FxHashMap<
        (ArchitecturalRole, ConventionScope),
        Vec<&ArchitecturalRoleFinding>,
    > = FxHashMap::default();
    for &sym in &convention_symbols {
        for sc in [ConventionScope::from(sym.scope), ConventionScope::Any] {
            group_map
                .entry((sym.primary_role, sc))
                .or_default()
                .push(sym);
        }
    }

    struct ConventionGroupBucket<'a> {
        role: ArchitecturalRole,
        scope: ConventionScope,
        members: Vec<&'a ArchitecturalRoleFinding>,
    }

    let mut groups_sorted: Vec<ConventionGroupBucket<'_>> = group_map
        .into_iter()
        .map(|((role, scope), members)| ConventionGroupBucket {
            role,
            scope,
            members,
        })
        .collect();
    groups_sorted.sort_by(|a, b| {
        a.role
            .precedence_index()
            .cmp(&b.role.precedence_index())
            .then_with(|| js_locale_compare(a.scope.as_str(), b.scope.as_str()))
    });

    let value_of = |sym: &ArchitecturalRoleFinding, dim: ConventionDimension| -> &'static str {
        match dim {
            ConventionDimension::Module => sym.placement.module.as_str(),
            ConventionDimension::Directory => sym.placement.directory.as_str(),
            ConventionDimension::Colocation => sym.placement.colocation.as_str(),
        }
    };

    let mut conventions: Vec<PlacementConvention> = Vec::new();
    let mut convention_groups: Vec<ConventionGroup> = Vec::new();

    for ConventionGroupBucket {
        role,
        scope,
        members,
    } in groups_sorted
    {
        let mut dimensions: BTreeMap<ConventionDimension, ConventionDimensionSummary> =
            BTreeMap::new();
        for dim in ConventionDimension::ORDERED {
            let mut by_value: FxHashMap<&str, Vec<&ArchitecturalRoleFinding>> =
                FxHashMap::default();
            for &member in &members {
                by_value
                    .entry(value_of(member, dim))
                    .or_default()
                    .push(member);
            }
            let mut values: Vec<ConventionDimensionValue> = by_value
                .iter()
                .map(|(&val, list)| ConventionDimensionValue {
                    value: val.to_owned(),
                    symbols: list.len(),
                })
                .collect();
            values.sort_by(|a, b| {
                b.symbols
                    .cmp(&a.symbols)
                    .then_with(|| js_locale_compare(&a.value, &b.value))
            });

            let qualifying: Vec<&ConventionDimensionValue> = values
                .iter()
                .filter(|v| v.symbols >= policy.convention_min_support)
                .collect();
            let mut ids = Vec::new();
            for q in &qualifying {
                let q_members = by_value
                    .get(q.value.as_str())
                    .map_or(&[][..], Vec::as_slice);
                let others: Vec<&ArchitecturalRoleFinding> = members
                    .iter()
                    .copied()
                    .filter(|m| value_of(m, dim) != q.value.as_str())
                    .collect();
                let mut basenames: FxHashMap<&str, usize> = FxHashMap::default();
                for &m in q_members {
                    *basenames.entry(m.placement.basename.as_str()).or_insert(0) += 1;
                }
                let mut basename_list: Vec<ConventionBasenameCount> = basenames
                    .into_iter()
                    .map(|(b, count)| ConventionBasenameCount {
                        basename: b.to_owned(),
                        symbols: count,
                    })
                    .collect();
                basename_list.sort_by(|a, b| {
                    b.symbols
                        .cmp(&a.symbols)
                        .then_with(|| js_locale_compare(&a.basename, &b.basename))
                });
                basename_list.truncate(top_conventions_limit);

                let responsibility_ids = sorted_unique_locale(q_members.iter().flat_map(|m| {
                    if m.scope == ArchitecturalScopeClass::ResponsibilityLocal {
                        vec![
                            m.served
                                .as_ref()
                                .map_or_else(String::new, |s| s.responsibility.clone()),
                        ]
                    } else {
                        m.consumers.responsibilities.clone()
                    }
                }));
                let module_ids =
                    sorted_unique_locale(q_members.iter().map(|m| m.declaration.module.clone()));
                let symbol_ids =
                    sorted_unique_locale(q_members.iter().map(|m| m.symbol_id.clone()));
                let id = format!(
                    "{}/{}/{}={}",
                    role.as_str(),
                    scope.as_str(),
                    dim.as_str(),
                    q.value
                );
                ids.push(id.clone());
                conventions.push(PlacementConvention {
                    dimension: dim,
                    exceptions: ConventionExceptions {
                        symbols: others.len(),
                        symbol_ids: sorted_unique_locale(
                            others.iter().map(|m| m.symbol_id.clone()),
                        ),
                    },
                    id,
                    provenance: ConventionProvenance {
                        basenames: basename_list,
                    },
                    role,
                    scope,
                    support: ConventionSupport {
                        symbols: q_members.len(),
                        modules: module_ids.len(),
                        responsibilities: responsibility_ids.len(),
                        symbol_ids,
                        module_ids,
                        responsibility_ids,
                    },
                    value: q.value.clone(),
                });
            }
            let status = match qualifying.len() {
                0 => ConventionStatus::InsufficientEvidence,
                1 => ConventionStatus::Convention,
                _ => ConventionStatus::Competing,
            };
            dimensions.insert(
                dim,
                ConventionDimensionSummary {
                    status,
                    conventions: ids,
                    values,
                },
            );
        }
        convention_groups.push(ConventionGroup {
            dimensions,
            role,
            scope,
            symbols: members.len(),
        });
    }
    conventions.sort_by(|a, b| {
        b.support
            .symbols
            .cmp(&a.support.symbols)
            .then_with(|| js_locale_compare(&a.id, &b.id))
    });

    (conventions, convention_groups)
}
