use rustc_hash::FxHashMap;

use crate::internals::responsibilities::ResponsibilityModuleStatus;
use crate::internals::topology::{ROOT_DIRECTORY, directory_of};

use super::PrimitivesContext;
use super::composition::ModuleCompositionEntry;
use super::roles::{Classified, basename_of};
use super::types::{
    ArchitecturalRole, ArchitecturalRoleFinding, ArchitecturalScopeClass, ColocationSplit,
    PlacementColocationShape, PlacementDirectoryShape, PlacementModuleShape, RoleConsumersInfo,
    RoleDeclarationInfo, RoleEvidenceSummary, RoleLocalitySummary, RoleRelations, SymbolPlacement,
};

pub(super) fn build_symbol_findings(
    ctx: &PrimitivesContext<'_>,
    classified: &[Classified<'_>],
    compositions: &FxHashMap<String, ModuleCompositionEntry>,
    dedicated_directory: &FxHashMap<String, ArchitecturalRole>,
) -> Vec<ArchitecturalRoleFinding> {
    classified
        .iter()
        .map(|entry| {
            let f = &ctx.facts[entry.facts_idx];
            let symbol = f.symbol;
            let mod_ev = entry.module_evidence;
            let comp = compositions.get(&f.module);
            let dir =
                comp.map_or_else(|| directory_of(&f.module), |c| c.finding.directory.as_str());

            let module_shape = if comp.and_then(|c| c.dedicated_role) == Some(entry.primary_role) {
                PlacementModuleShape::DedicatedRoleModule
            } else {
                PlacementModuleShape::MixedRoleModule
            };

            let relative_resp = if entry.scope == ArchitecturalScopeClass::ResponsibilityLocal {
                entry.served.as_ref().map(|s| s.responsibility.as_str())
            } else {
                mod_ev.and_then(|m| m.region.as_deref())
            };

            let directory_shape = if ctx.above_regions(dir) {
                PlacementDirectoryShape::PackageRoot
            } else if dedicated_directory.get(dir) == Some(&entry.primary_role) {
                PlacementDirectoryShape::DedicatedRoleDirectory
            } else if let Some(rel) = relative_resp {
                let in_region = ctx
                    .region_by_id
                    .get(rel)
                    .is_some_and(|r| r.path.directories.iter().any(|d| d == dir));
                if !in_region {
                    PlacementDirectoryShape::OutsideResponsibility
                } else if ctx.region_root.get(rel).map(String::as_str) == Some(dir) {
                    PlacementDirectoryShape::ResponsibilityRoot
                } else {
                    PlacementDirectoryShape::InsideResponsibility
                }
            } else {
                PlacementDirectoryShape::NoResponsibility
            };

            let behavior_family = ArchitecturalRole::EXECUTABLE_ROLES.contains(&entry.primary_role);
            let colocation = if behavior_family {
                if comp.is_some_and(|c| c.exports_types) {
                    PlacementColocationShape::WithTypes
                } else {
                    PlacementColocationShape::WithoutTypes
                }
            } else if comp.is_some_and(|c| c.exports_behavior) {
                PlacementColocationShape::WithBehavior
            } else {
                PlacementColocationShape::WithoutBehavior
            };

            let mut relations = RoleRelations::default();
            if entry.roles.contains(&ArchitecturalRole::Contract) {
                let impls = ctx
                    .implementers_of
                    .get(symbol.id.as_str())
                    .map_or(&[][..], Vec::as_slice);
                let colocated = impls
                    .iter()
                    .filter(|id| {
                        ctx.facts_idx_by_id
                            .get(id.as_str())
                            .is_some_and(|&idx| ctx.facts[idx].module == f.module)
                    })
                    .count();
                relations.implementers = Some(ColocationSplit {
                    colocated,
                    elsewhere: impls.len().saturating_sub(colocated),
                });
            }
            if entry.roles.contains(&ArchitecturalRole::Schema) {
                let derived = ctx
                    .derived_types_of
                    .get(symbol.id.as_str())
                    .map_or(&[][..], Vec::as_slice);
                let colocated = derived
                    .iter()
                    .filter(|&&idx| ctx.facts[idx].module == f.module)
                    .count();
                relations.derived_types = Some(ColocationSplit {
                    colocated,
                    elsewhere: derived.len().saturating_sub(colocated),
                });
            }

            ArchitecturalRoleFinding {
                concept_seed: ctx.seed_kind.contains_key(symbol.id.as_str()),
                consumers: RoleConsumersInfo {
                    modules: f
                        .context
                        .map(|c| c.consumer_modules)
                        .or_else(|| f.finding.map(|fl| fl.consumers.modules))
                        .unwrap_or(0),
                    responsibilities: entry.consumer_responsibilities.clone(),
                    unresolved_modules: entry.unresolved_consumers,
                    path_regions: f.finding.map_or(0, |fl| fl.consumers.regions),
                },
                declaration: RoleDeclarationInfo {
                    module: f.module.clone(),
                    directory: mod_ev.map_or_else(
                        || directory_of(&f.module).to_owned(),
                        |m| m.directory.clone(),
                    ),
                    path_region: mod_ev
                        .map_or_else(|| ROOT_DIRECTORY.to_owned(), |m| m.path_region.clone()),
                    responsibility: mod_ev.and_then(|m| m.region.clone()),
                    placed: mod_ev.and_then(|m| m.region.as_ref()).is_some(),
                    status: mod_ev.map_or(ResponsibilityModuleStatus::Unresolved, |m| m.status),
                },
                evidence: RoleEvidenceSummary {
                    roles: entry.role_evidence.clone(),
                    scope: entry.scope_evidence,
                },
                exported: symbol.exported,
                kind: symbol.kind,
                limitations: entry.limitations.clone(),
                locality: f.finding.map(|fl| RoleLocalitySummary {
                    distribution: fl.distribution,
                    placement: fl.placement,
                    usage: fl.usage,
                }),
                name: symbol.name.clone(),
                placement: SymbolPlacement {
                    aggregator_exposed: f.finding.is_some_and(|fl| fl.consumers.mediated > 0),
                    basename: basename_of(&f.module),
                    colocation,
                    directory: directory_shape,
                    module: module_shape,
                },
                primary_role: entry.primary_role,
                relations,
                responsibility_context: f.context.map(|c| c.locality),
                roles: entry.roles.clone(),
                scope: entry.scope,
                served: entry.served.clone(),
                symbol_id: symbol.id.clone(),
            }
        })
        .collect()
}
