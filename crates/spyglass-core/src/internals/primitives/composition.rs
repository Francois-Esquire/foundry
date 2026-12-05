use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::internals::responsibilities::ResponsibilityModuleStatus;
use crate::internals::topology::{InternalModuleRole, ROOT_DIRECTORY, SymbolKind, directory_of};
use crate::ordering::{js_locale_compare, share, sorted_unique_locale};

use super::PrimitivesContext;
use super::roles::{Classified, basename_of};
use super::types::{
    ArchitecturalRole, ArchitecturalScopeClass, ColocationPattern, DominantRoleInfo,
    ModuleCompositionSummary, ModuleFragmentation, ModuleResponsibilityCount,
    ModuleRoleComposition, ModuleScopeComposition, PrimitiveModuleFinding, PrimitiveModuleShape,
};

pub(super) struct ModuleCompositionEntry {
    pub(super) dedicated_role: Option<ArchitecturalRole>,
    pub(super) exports_behavior: bool,
    pub(super) exports_types: bool,
    pub(super) finding: PrimitiveModuleFinding,
}

fn scope_group_of(entry: &Classified<'_>) -> Option<String> {
    match entry.scope {
        ArchitecturalScopeClass::ResponsibilityLocal => Some(format!(
            "responsibility-local:{}",
            entry
                .served
                .as_ref()
                .map_or("", |s| s.responsibility.as_str())
        )),
        ArchitecturalScopeClass::CrossResponsibility | ArchitecturalScopeClass::PackageWide => {
            Some(entry.scope.as_str().to_owned())
        }
        _ => None,
    }
}

fn responsibilities_served(entry: &Classified<'_>) -> Vec<String> {
    match entry.scope {
        ArchitecturalScopeClass::ResponsibilityLocal => vec![
            entry
                .served
                .as_ref()
                .map_or_else(String::new, |s| s.responsibility.clone()),
        ],
        ArchitecturalScopeClass::CrossResponsibility | ArchitecturalScopeClass::PackageWide => {
            entry.consumer_responsibilities.clone()
        }
        _ => Vec::new(),
    }
}

pub(super) fn build_module_compositions(
    ctx: &PrimitivesContext<'_>,
    classified: &[Classified<'_>],
    schema_symbols: &FxHashSet<String>,
) -> (
    FxHashMap<String, ModuleCompositionEntry>,
    FxHashMap<String, ArchitecturalRole>,
) {
    let mut by_module: FxHashMap<&str, Vec<usize>> = FxHashMap::default();
    for (idx, entry) in classified.iter().enumerate() {
        by_module
            .entry(ctx.facts[entry.facts_idx].module.as_str())
            .or_default()
            .push(idx);
    }

    let is_aggregator = |module: &str| -> bool {
        ctx.module_evidence
            .get(module)
            .is_some_and(|e| e.roles.contains(&InternalModuleRole::Aggregator))
    };

    let all_modules = sorted_unique_locale(
        by_module
            .keys()
            .copied()
            .chain(ctx.module_evidence.keys().copied()),
    );

    let mut compositions: FxHashMap<String, ModuleCompositionEntry> = FxHashMap::default();
    for module in &all_modules {
        let entry_indices = by_module
            .get(module.as_str())
            .map_or(&[][..], Vec::as_slice);
        let entries: Vec<&Classified<'_>> = entry_indices.iter().map(|&i| &classified[i]).collect();
        let exported: Vec<&Classified<'_>> = entries
            .iter()
            .copied()
            .filter(|e| ctx.facts[e.facts_idx].symbol.exported)
            .collect();
        let classified_exported: Vec<&Classified<'_>> = exported
            .iter()
            .copied()
            .filter(|e| e.primary_role != ArchitecturalRole::Unknown)
            .collect();

        let mut roles_map: BTreeMap<ArchitecturalRole, usize> = BTreeMap::new();
        let mut scopes_map: BTreeMap<ArchitecturalScopeClass, usize> = BTreeMap::new();
        for entry in &entries {
            *roles_map.entry(entry.primary_role).or_insert(0) += 1;
            *scopes_map.entry(entry.scope).or_insert(0) += 1;
        }

        let mut exp_role_counts: FxHashMap<ArchitecturalRole, usize> = FxHashMap::default();
        for entry in &classified_exported {
            *exp_role_counts.entry(entry.primary_role).or_insert(0) += 1;
        }
        let mut ranked_roles: Vec<(ArchitecturalRole, usize)> =
            exp_role_counts.into_iter().collect();
        ranked_roles.sort_by(|a, b| {
            b.1.cmp(&a.1)
                .then_with(|| a.0.precedence_index().cmp(&b.0.precedence_index()))
        });
        let dominant = ranked_roles.first().copied();
        let dominant_share =
            dominant.map_or(0.0, |(_, count)| share(count, classified_exported.len()));

        let roles_shape = if classified_exported.is_empty() {
            ModuleRoleComposition::None
        } else if dominant_share >= ctx.policy.dedicated_role_share {
            ModuleRoleComposition::SingleRole
        } else {
            ModuleRoleComposition::MixedRole
        };

        let mut scope_groups: FxHashSet<String> = FxHashSet::default();
        for entry in &exported {
            if let Some(group) = scope_group_of(entry) {
                scope_groups.insert(group);
            }
        }
        let scopes_shape = match scope_groups.len() {
            0 => ModuleScopeComposition::None,
            1 => ModuleScopeComposition::SingleScope,
            _ => ModuleScopeComposition::MixedScope,
        };

        let mut served_counts: FxHashMap<String, usize> = FxHashMap::default();
        for entry in &exported {
            for rid in responsibilities_served(entry) {
                *served_counts.entry(rid).or_insert(0) += 1;
            }
        }
        let mut responsibility_list: Vec<ModuleResponsibilityCount> = served_counts
            .into_iter()
            .map(|(id, symbols)| ModuleResponsibilityCount { id, symbols })
            .collect();
        responsibility_list.sort_by(|a, b| {
            b.symbols
                .cmp(&a.symbols)
                .then_with(|| js_locale_compare(&a.id, &b.id))
        });

        let local_groups: FxHashSet<&str> = exported
            .iter()
            .filter(|e| e.scope == ArchitecturalScopeClass::ResponsibilityLocal)
            .map(|e| e.served.as_ref().map_or("", |s| s.responsibility.as_str()))
            .collect();
        let count_scope =
            |target: ArchitecturalScopeClass| exported.iter().filter(|e| e.scope == target).count();

        let hub_roles = |candidates: &[ArchitecturalRole]| -> bool {
            let members: Vec<&Classified<'_>> = exported
                .iter()
                .copied()
                .filter(|e| candidates.contains(&e.primary_role))
                .collect();
            let regions: FxHashSet<String> = members
                .iter()
                .flat_map(|e| responsibilities_served(e))
                .collect();
            members.len() >= ctx.policy.hub_min_symbols
                && regions.len() >= ctx.policy.hub_min_responsibilities
        };

        let mut shapes = Vec::new();
        if is_aggregator(module) {
            shapes.push(PrimitiveModuleShape::Aggregator);
        } else {
            if hub_roles(&ArchitecturalRole::PRIMITIVE_ROLES) {
                shapes.push(PrimitiveModuleShape::PrimitiveHub);
            }
            if hub_roles(&[ArchitecturalRole::Contract]) {
                shapes.push(PrimitiveModuleShape::ContractHub);
            }
            if hub_roles(&[ArchitecturalRole::Configuration]) {
                shapes.push(PrimitiveModuleShape::ConfigurationHub);
            }
            let executable = classified_exported
                .iter()
                .filter(|e| ArchitecturalRole::EXECUTABLE_ROLES.contains(&e.primary_role))
                .count();
            if !classified_exported.is_empty()
                && share(executable, classified_exported.len()) >= ctx.policy.dedicated_role_share
            {
                shapes.push(PrimitiveModuleShape::ImplementationModule);
            }
        }

        let mut colocations = Vec::new();
        let has_contract_impl = entries
            .iter()
            .filter(|e| e.roles.contains(&ArchitecturalRole::Contract))
            .any(|contract| {
                ctx.implementers_of
                    .get(ctx.facts[contract.facts_idx].symbol.id.as_str())
                    .is_some_and(|impls| {
                        impls.iter().any(|id| {
                            ctx.facts_idx_by_id
                                .get(id.as_str())
                                .is_some_and(|&idx| ctx.facts[idx].module == *module)
                        })
                    })
            });
        if has_contract_impl {
            colocations.push(ColocationPattern::ContractImplementation);
        }
        let has_schema_type = entries.iter().any(|e| {
            let f = &ctx.facts[e.facts_idx];
            f.symbol.kind == SymbolKind::Type
                && f.declaration.type_queries.as_deref().is_some_and(|qs| {
                    qs.iter().any(|id| {
                        schema_symbols.contains(id)
                            && ctx
                                .facts_idx_by_id
                                .get(id.as_str())
                                .is_some_and(|&idx| ctx.facts[idx].module == *module)
                    })
                })
        });
        if has_schema_type {
            colocations.push(ColocationPattern::SchemaType);
        }
        let exports_behavior = exported
            .iter()
            .any(|e| ArchitecturalRole::EXECUTABLE_ROLES.contains(&e.primary_role));
        let exports_types = exported
            .iter()
            .any(|e| ArchitecturalRole::TYPE_FAMILY.contains(&e.primary_role));
        if exports_types && exports_behavior {
            colocations.push(ColocationPattern::TypeBehavior);
        }
        if exported
            .iter()
            .any(|e| e.primary_role == ArchitecturalRole::Constant)
            && exports_behavior
        {
            colocations.push(ColocationPattern::ConstantBehavior);
        }

        let ev = ctx.module_evidence.get(module.as_str()).copied();
        let basename = basename_of(module);
        let unplaced = count_scope(ArchitecturalScopeClass::Unplaced);
        let unclear = count_scope(ArchitecturalScopeClass::Unclear);

        let finding = PrimitiveModuleFinding {
            ambiguity: ctx.ambiguity_by_module.get(module.as_str()).copied(),
            basename: basename.clone(),
            colocations,
            composition: ModuleCompositionSummary {
                roles: roles_shape,
                scopes: scopes_shape,
                dominant_role: dominant.map(|(role, _)| DominantRoleInfo {
                    role,
                    share: dominant_share,
                }),
                scope_groups: scope_groups.len(),
            },
            directory: ev.map_or_else(|| directory_of(module).to_owned(), |e| e.directory.clone()),
            exported_symbols: exported.len(),
            fragmentation: ModuleFragmentation {
                local_groups: local_groups.len(),
                cross_responsibility: count_scope(ArchitecturalScopeClass::CrossResponsibility),
                package_wide: count_scope(ArchitecturalScopeClass::PackageWide),
                unplaced,
                unclear,
            },
            module: module.clone(),
            path_region: ev.map_or_else(|| ROOT_DIRECTORY.to_owned(), |e| e.path_region.clone()),
            responsibilities: responsibility_list,
            responsibility: ev.and_then(|e| e.region.clone()),
            role_basename: ctx.policy.role_basenames.iter().any(|rb| rb == &basename),
            roles: roles_map,
            scopes: scopes_map,
            shapes,
            status: ev.map_or(ResponsibilityModuleStatus::Unresolved, |e| e.status),
            symbols: entries.len(),
            unresolved_symbols: unplaced + unclear,
        };

        let dedicated_role = if roles_shape == ModuleRoleComposition::SingleRole {
            dominant.map(|(role, _)| role)
        } else {
            None
        };

        compositions.insert(
            module.clone(),
            ModuleCompositionEntry {
                dedicated_role,
                exports_behavior,
                exports_types,
                finding,
            },
        );
    }

    let mut modules_by_dir: FxHashMap<&str, Vec<&ModuleCompositionEntry>> = FxHashMap::default();
    for comp in compositions.values() {
        modules_by_dir
            .entry(comp.finding.directory.as_str())
            .or_default()
            .push(comp);
    }
    let mut dedicated_directory: FxHashMap<String, ArchitecturalRole> = FxHashMap::default();
    for (dir, list) in &modules_by_dir {
        let contributing: Vec<&ModuleCompositionEntry> = list
            .iter()
            .copied()
            .filter(|c| c.finding.composition.roles != ModuleRoleComposition::None)
            .collect();
        if let Some(first_role) = contributing.first().and_then(|c| c.dedicated_role)
            && contributing
                .iter()
                .all(|c| c.dedicated_role == Some(first_role))
        {
            dedicated_directory.insert((*dir).to_owned(), first_role);
        }
    }

    (compositions, dedicated_directory)
}
