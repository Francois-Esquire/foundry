use std::collections::BTreeMap;

use rustc_hash::FxHashSet;

use crate::internals::responsibilities::InternalResponsibilityReport;
use crate::ordering::js_locale_compare;

use super::roles::{Classified, SymbolFacts};
use super::types::{
    ArchitecturalRole, ArchitecturalRoleFinding, ArchitecturalScopeClass, ColocationPattern,
    ConventionDimension, ConventionGroup, ConventionScope, ConventionStatus,
    ConventionStatusCounts, ConventionSummaryCounts, ModuleCompositionCounts,
    ModuleRoleComposition, ModuleScopeComposition, PrimitiveAmbiguity, PrimitiveAmbiguityReason,
    PrimitiveConventionSummary, PrimitiveLimitation, PrimitiveModuleFinding, PrimitiveModuleShape,
    UnresolvedModulesSummary,
};

pub(super) fn collect_unresolved_ambiguities(
    facts: &[SymbolFacts<'_>],
    classified: &[Classified<'_>],
) -> Vec<PrimitiveAmbiguity> {
    let mut unresolved: Vec<PrimitiveAmbiguity> = Vec::new();
    for entry in classified {
        let f = &facts[entry.facts_idx];
        let id = &f.symbol.id;
        if entry.primary_role == ArchitecturalRole::Unknown {
            unresolved.push(PrimitiveAmbiguity {
                detail: f.symbol.kind.as_str().to_owned(),
                reason: PrimitiveAmbiguityReason::NoRoleEvidence,
                symbol_id: id.clone(),
            });
        }
        if let Some(hint_role) = entry.naming_disagrees {
            unresolved.push(PrimitiveAmbiguity {
                detail: format!(
                    "name suggests {}; structure says {}",
                    hint_role.as_str(),
                    entry.primary_role.as_str()
                ),
                reason: PrimitiveAmbiguityReason::NamingDisagrees,
                symbol_id: id.clone(),
            });
        }
        if entry.scope == ArchitecturalScopeClass::Unclear {
            let (reason, detail) = if f.context.is_none() {
                let d = if f.symbol.package_public {
                    "package-public, no internal consumer".to_owned()
                } else {
                    "exported, no internal consumer".to_owned()
                };
                (PrimitiveAmbiguityReason::NoInternalConsumers, d)
            } else {
                (
                    PrimitiveAmbiguityReason::NoPlacedConsumers,
                    format!("{} unresolved consumers", entry.unresolved_consumers),
                )
            };
            unresolved.push(PrimitiveAmbiguity {
                detail,
                reason,
                symbol_id: id.clone(),
            });
        }
    }
    unresolved.sort_by(|a, b| {
        js_locale_compare(&a.symbol_id, &b.symbol_id)
            .then_with(|| a.reason.order_index().cmp(&b.reason.order_index()))
    });
    unresolved
}

pub(super) fn summarize_primitives(
    symbols: &[ArchitecturalRoleFinding],
    modules: &[PrimitiveModuleFinding],
    groups: &[ConventionGroup],
    unresolved: &[PrimitiveAmbiguity],
    responsibilities: &InternalResponsibilityReport,
) -> PrimitiveConventionSummary {
    let mut by_role: BTreeMap<ArchitecturalRole, usize> = ArchitecturalRole::ALL
        .iter()
        .copied()
        .map(|r| (r, 0))
        .collect();
    let mut by_scope: BTreeMap<ArchitecturalScopeClass, usize> = ArchitecturalScopeClass::ALL
        .iter()
        .copied()
        .map(|s| (s, 0))
        .collect();
    let mut matrix: BTreeMap<ArchitecturalRole, BTreeMap<ArchitecturalScopeClass, usize>> =
        ArchitecturalRole::ALL
            .iter()
            .copied()
            .map(|r| {
                (
                    r,
                    ArchitecturalScopeClass::ALL
                        .iter()
                        .copied()
                        .map(|s| (s, 0))
                        .collect(),
                )
            })
            .collect();
    let mut limitations: BTreeMap<PrimitiveLimitation, usize> = PrimitiveLimitation::ALL
        .iter()
        .copied()
        .map(|l| (l, 0))
        .collect();

    let mut multi_role_symbols = 0usize;
    for sym in symbols {
        *by_role.entry(sym.primary_role).or_insert(0) += 1;
        *by_scope.entry(sym.scope).or_insert(0) += 1;
        if let Some(row) = matrix.get_mut(&sym.primary_role) {
            *row.entry(sym.scope).or_insert(0) += 1;
        }
        if sym.roles.len() > 1 {
            multi_role_symbols += 1;
        }
        for &lim in &sym.limitations {
            *limitations.entry(lim).or_insert(0) += 1;
        }
    }

    let mut by_module_shape: BTreeMap<PrimitiveModuleShape, usize> = PrimitiveModuleShape::ALL
        .iter()
        .copied()
        .map(|s| (s, 0))
        .collect();
    let mut by_colocation: BTreeMap<ColocationPattern, usize> = ColocationPattern::ALL
        .iter()
        .copied()
        .map(|c| (c, 0))
        .collect();
    let mut roles_comp: BTreeMap<ModuleRoleComposition, usize> = ModuleRoleComposition::ALL
        .iter()
        .copied()
        .map(|k| (k, 0))
        .collect();
    let mut scopes_comp: BTreeMap<ModuleScopeComposition, usize> = ModuleScopeComposition::ALL
        .iter()
        .copied()
        .map(|k| (k, 0))
        .collect();

    let mut misleading_role_basenames = 0usize;
    for module in modules {
        *roles_comp.entry(module.composition.roles).or_insert(0) += 1;
        *scopes_comp.entry(module.composition.scopes).or_insert(0) += 1;
        for &shape in &module.shapes {
            *by_module_shape.entry(shape).or_insert(0) += 1;
        }
        for &coloc in &module.colocations {
            *by_colocation.entry(coloc).or_insert(0) += 1;
        }
        if module.role_basename && module.composition.scopes == ModuleScopeComposition::MixedScope {
            misleading_role_basenames += 1;
        }
    }

    let count_conventions = |scoped: bool| -> ConventionStatusCounts {
        let mut counts = ConventionStatusCounts::default();
        for group in groups {
            if (group.scope == ConventionScope::Any) == scoped {
                continue;
            }
            for dim in ConventionDimension::ORDERED {
                if let Some(entry) = group.dimensions.get(&dim) {
                    match entry.status {
                        ConventionStatus::Convention => counts.convention += 1,
                        ConventionStatus::Competing => counts.competing += 1,
                        ConventionStatus::InsufficientEvidence => counts.insufficient_evidence += 1,
                    }
                    counts.observed += entry.conventions.len();
                }
            }
        }
        counts
    };

    let unresolved_mod_set: FxHashSet<&str> = responsibilities
        .unresolved
        .iter()
        .map(|u| u.module.as_str())
        .collect();
    let mut unresolved_by_shape: BTreeMap<PrimitiveModuleShape, usize> = PrimitiveModuleShape::ALL
        .iter()
        .copied()
        .map(|s| (s, 0))
        .collect();
    let mut explained = 0usize;
    let mut mixed_scope = 0usize;
    for module in modules {
        if !unresolved_mod_set.contains(module.module.as_str()) {
            continue;
        }
        let is_mixed = module.composition.scopes == ModuleScopeComposition::MixedScope;
        if is_mixed {
            mixed_scope += 1;
        }
        for &shape in &module.shapes {
            *unresolved_by_shape.entry(shape).or_insert(0) += 1;
        }
        if is_mixed || !module.shapes.is_empty() {
            explained += 1;
        }
    }

    let mut by_ambiguity: BTreeMap<PrimitiveAmbiguityReason, usize> = PrimitiveAmbiguityReason::ALL
        .iter()
        .copied()
        .map(|r| (r, 0))
        .collect();
    for amb in unresolved {
        *by_ambiguity.entry(amb.reason).or_insert(0) += 1;
    }

    let total_unresolved_mods = unresolved_mod_set.len();
    PrimitiveConventionSummary {
        by_ambiguity,
        by_colocation,
        by_module_composition: ModuleCompositionCounts {
            roles: roles_comp,
            scopes: scopes_comp,
        },
        by_module_shape,
        by_role,
        by_scope,
        conventions: ConventionSummaryCounts {
            role_and_scope: count_conventions(true),
            role_alone: count_conventions(false),
        },
        exported_symbols: symbols.iter().filter(|s| s.exported).count(),
        limitations,
        matrix,
        misleading_role_basenames,
        modules: modules.len(),
        multi_role_symbols,
        symbols: symbols.len(),
        unresolved_modules: UnresolvedModulesSummary {
            total: total_unresolved_mods,
            explained,
            by_shape: unresolved_by_shape,
            mixed_scope,
            unexplained: total_unresolved_mods.saturating_sub(explained),
        },
    }
}
