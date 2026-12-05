use rustc_hash::{FxHashMap, FxHashSet};

use crate::discovery::ModuleRoleKind;
use crate::internals::composition::{CompositionRoleKind, ImportUses};
use crate::internals::responsibilities::{
    ResponsibilityAmbiguityReason, ResponsibilityModuleStatus,
};
use crate::internals::topology::{InternalModuleNode, InternalModuleRole, PackageLocalReport};
use crate::ordering::sorted_unique_locale;

use super::RewiringFacts;
use super::types::RewiringCompositionEvidence;

pub const ALL_COMPOSITION_ROLES: [CompositionRoleKind; 7] = [
    CompositionRoleKind::Composition,
    CompositionRoleKind::Registration,
    CompositionRoleKind::Orchestration,
    CompositionRoleKind::Provision,
    CompositionRoleKind::Aggregation,
    CompositionRoleKind::OrdinaryDependency,
    CompositionRoleKind::Unclear,
];

pub const WIRING_ROLES: [CompositionRoleKind; 4] = [
    CompositionRoleKind::Composition,
    CompositionRoleKind::Registration,
    CompositionRoleKind::Orchestration,
    CompositionRoleKind::Provision,
];

#[must_use]
pub const fn composition_role_definition(role: CompositionRoleKind) -> &'static str {
    match role {
        CompositionRoleKind::Aggregation => "a syntactic aggregator",
        CompositionRoleKind::Composition => {
            "constructs or renders bindings from at least the minimum wired responsibilities"
        }
        CompositionRoleKind::Orchestration => {
            "calls bindings from at least the minimum wired responsibilities while exporting at most the orchestration maximum"
        }
        CompositionRoleKind::OrdinaryDependency => {
            "fewer than two responsibilities depended on, or none of the wiring shapes across them"
        }
        CompositionRoleKind::Provision => {
            "passes bindings from at least the minimum wired responsibilities into calls"
        }
        CompositionRoleKind::Registration => {
            "places bindings from at least the minimum wired responsibilities in object or array literals"
        }
        CompositionRoleKind::Unclear => {
            "an unresolved wide-dependent module without wiring evidence across responsibilities"
        }
    }
}

pub(super) fn compute_composition_evidence(
    node: &InternalModuleNode,
    facts: &RewiringFacts<'_>,
    local: &PackageLocalReport,
    uses_by_source_target: &FxHashMap<(&str, &str), ImportUses>,
) -> RewiringCompositionEvidence {
    let own = facts.region_of(&node.id);
    let targets = facts
        .edges_by_source
        .get(node.id.as_str())
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let mut reached: FxHashSet<&str> = FxHashSet::default();
    let mut unresolved_targets = 0usize;
    let mut wiring = ImportUses::default();
    let mut wired_constructed: FxHashSet<&str> = FxHashSet::default();
    let mut wired_called: FxHashSet<&str> = FxHashSet::default();
    let mut wired_argument: FxHashSet<&str> = FxHashSet::default();
    let mut wired_collected: FxHashSet<&str> = FxHashSet::default();
    let mut wired_rendered: FxHashSet<&str> = FxHashSet::default();

    for &edge in targets {
        let region = facts.region_of(&edge.target);
        match region {
            None => unresolved_targets += 1,
            Some(r) if Some(r) != own => {
                reached.insert(r);
            }
            Some(_) => {}
        }
        if let Some(uses) = uses_by_source_target.get(&(edge.source.as_str(), edge.target.as_str()))
        {
            wiring.constructed += uses.constructed;
            wiring.called += uses.called;
            wiring.argument += uses.argument;
            wiring.collected += uses.collected;
            wiring.rendered += uses.rendered;
            if let Some(r) = region.filter(|&r| Some(r) != own) {
                if uses.constructed > 0 {
                    wired_constructed.insert(r);
                }
                if uses.called > 0 {
                    wired_called.insert(r);
                }
                if uses.argument > 0 {
                    wired_argument.insert(r);
                }
                if uses.collected > 0 {
                    wired_collected.insert(r);
                }
                if uses.rendered > 0 {
                    wired_rendered.insert(r);
                }
            }
        }
    }

    let evidence_entry = facts.module_evidence.get(node.id.as_str()).copied();
    let is_aggregator = local
        .module_roles
        .get(&node.id)
        .is_some_and(|r| r.kind == ModuleRoleKind::Aggregator)
        || evidence_entry.is_some_and(|e| e.roles.contains(&InternalModuleRole::Aggregator));

    let mut evidence: Vec<String> = Vec::new();
    let mut roles: Vec<CompositionRoleKind> = Vec::new();
    let minimum_wired = facts.policy.composition_root.minimum_wired_responsibilities;

    if is_aggregator {
        roles.push(CompositionRoleKind::Aggregation);
        evidence.push("syntactic aggregator".to_owned());
    } else if reached.len() >= 2 {
        let constructed_union: FxHashSet<&str> = wired_constructed
            .iter()
            .chain(wired_rendered.iter())
            .copied()
            .collect();
        if constructed_union.len() >= minimum_wired {
            roles.push(CompositionRoleKind::Composition);
            evidence.push(format!(
                "constructs or renders {} bindings from {} responsibilities",
                wiring.constructed + wiring.rendered,
                constructed_union.len()
            ));
        }
        if wired_collected.len() >= minimum_wired {
            roles.push(CompositionRoleKind::Registration);
            evidence.push(format!(
                "collects {} bindings from {} responsibilities",
                wiring.collected,
                wired_collected.len()
            ));
        }
        if wired_called.len() >= minimum_wired
            && node.exported_symbols <= facts.policy.orchestration.maximum_exported_symbols
        {
            roles.push(CompositionRoleKind::Orchestration);
            evidence.push(format!(
                "calls {} bindings from {} responsibilities, exports {}",
                wiring.called,
                wired_called.len(),
                node.exported_symbols
            ));
        }
        if wired_argument.len() >= minimum_wired {
            roles.push(CompositionRoleKind::Provision);
            evidence.push(format!(
                "passes {} bindings from {} responsibilities into calls",
                wiring.argument,
                wired_argument.len()
            ));
        }
    }

    if roles.is_empty() {
        if facts.ambiguity_of.get(node.id.as_str())
            == Some(&ResponsibilityAmbiguityReason::WideDependent)
        {
            roles.push(CompositionRoleKind::Unclear);
        } else {
            roles.push(CompositionRoleKind::OrdinaryDependency);
        }
    }

    let wired_responsibilities = sorted_unique_locale(
        wired_constructed
            .iter()
            .chain(wired_called.iter())
            .chain(wired_argument.iter())
            .chain(wired_collected.iter())
            .chain(wired_rendered.iter())
            .copied(),
    );
    let wiring_sites = wiring.total();
    let has_wiring_role = roles.iter().any(|r| WIRING_ROLES.contains(r));
    let composition_root = has_wiring_role
        && reached.len() >= facts.policy.composition_root.minimum_responsibilities
        && node.exported_symbols <= facts.policy.composition_root.maximum_exported_symbols
        && wiring_sites >= facts.policy.composition_root.minimum_wiring_sites
        && wired_responsibilities.len() >= minimum_wired;
    if composition_root {
        evidence.push(format!(
            "depends on {} responsibilities, exports {}, {} wiring sites",
            reached.len(),
            node.exported_symbols,
            wiring_sites
        ));
    }

    RewiringCompositionEvidence {
        ambiguity: facts.ambiguity_of.get(node.id.as_str()).copied(),
        behavior_mass: evidence_entry.map_or(0, |e| e.behavior_mass),
        composition_root,
        declared_symbols: node.declared_symbols,
        evidence,
        exported_symbols: node.exported_symbols,
        fan_in: node.fan_in,
        fan_out: node.fan_out,
        module: node.id.clone(),
        provided_symbols: node.provided_symbols,
        responsibilities: sorted_unique_locale(reached),
        responsibility: own.map(str::to_owned),
        roles,
        status: evidence_entry.map_or(ResponsibilityModuleStatus::Unresolved, |e| e.status),
        unresolved_targets,
        wired_responsibilities,
        wiring,
    }
}
