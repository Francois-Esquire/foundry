use rustc_hash::FxHashSet;
use serde::{Deserialize, Serialize};

use crate::config::policy::CompositionRootPolicy;
use crate::discovery::ModuleRoleKind;
use crate::ordering::js_locale_compare;

crate::wire_enum! {
    ord
    pub enum CompositionRoleKind {
        Aggregation = "aggregation",
        Composition = "composition",
        Registration = "registration",
        Orchestration = "orchestration",
        Provision = "provision",
        Unclear = "unclear",
        OrdinaryDependency = "ordinary-dependency",
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImportUses {
    pub argument: usize,
    pub called: usize,
    pub collected: usize,
    pub constructed: usize,
    pub rendered: usize,
}

impl ImportUses {
    #[must_use]
    pub fn total(&self) -> usize {
        self.argument + self.called + self.collected + self.constructed + self.rendered
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutgoingRegionUse {
    pub target_region: Option<String>,
    pub uses: ImportUses,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModuleCompositionInput {
    pub module: String,
    pub own_region: Option<String>,
    pub exported_symbols: usize,
    pub syntactic_role: ModuleRoleKind,
    pub is_wide_dependent_unresolved: bool,
    pub outgoing: Vec<OutgoingRegionUse>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompositionEvidence {
    pub module: String,
    pub roles: Vec<CompositionRoleKind>,
    pub composition_root: bool,
    pub reached_responsibilities: usize,
    pub wired_responsibilities: usize,
    pub wiring_sites: usize,
}

#[must_use]
pub fn analyze_composition_roles(
    inputs: &[ModuleCompositionInput],
    policy: &CompositionRootPolicy,
) -> Vec<CompositionEvidence> {
    let mut results = Vec::with_capacity(inputs.len());
    for input in inputs {
        let mut reached: FxHashSet<&str> = FxHashSet::default();
        let mut wired_constructed_or_rendered: FxHashSet<&str> = FxHashSet::default();
        let mut wired_collected: FxHashSet<&str> = FxHashSet::default();
        let mut wired_called: FxHashSet<&str> = FxHashSet::default();
        let mut wired_argument: FxHashSet<&str> = FxHashSet::default();
        let mut wired_all: FxHashSet<&str> = FxHashSet::default();
        let mut wiring_sites = 0usize;

        for edge in &input.outgoing {
            wiring_sites += edge.uses.total();
            let Some(target) = edge.target_region.as_deref() else {
                continue;
            };
            if input.own_region.as_deref() == Some(target) {
                continue;
            }
            reached.insert(target);
            if edge.uses.constructed > 0 || edge.uses.rendered > 0 {
                wired_constructed_or_rendered.insert(target);
                wired_all.insert(target);
            }
            if edge.uses.collected > 0 {
                wired_collected.insert(target);
                wired_all.insert(target);
            }
            if edge.uses.called > 0 {
                wired_called.insert(target);
                wired_all.insert(target);
            }
            if edge.uses.argument > 0 {
                wired_argument.insert(target);
                wired_all.insert(target);
            }
        }

        let mut roles = Vec::new();
        if input.syntactic_role == ModuleRoleKind::Aggregator {
            roles.push(CompositionRoleKind::Aggregation);
        } else {
            let min_wired = policy.minimum_wired_responsibilities;
            if reached.len() >= 2 {
                if wired_constructed_or_rendered.len() >= min_wired {
                    roles.push(CompositionRoleKind::Composition);
                }
                if wired_collected.len() >= min_wired {
                    roles.push(CompositionRoleKind::Registration);
                }
                if wired_called.len() >= min_wired
                    && input.exported_symbols <= policy.orchestration_max_exported_symbols
                {
                    roles.push(CompositionRoleKind::Orchestration);
                }
                if wired_argument.len() >= min_wired {
                    roles.push(CompositionRoleKind::Provision);
                }
            }
            if roles.is_empty() {
                if input.is_wide_dependent_unresolved {
                    roles.push(CompositionRoleKind::Unclear);
                } else {
                    roles.push(CompositionRoleKind::OrdinaryDependency);
                }
            }
        }

        let has_wiring_role = roles.iter().any(|role| {
            matches!(
                role,
                CompositionRoleKind::Composition
                    | CompositionRoleKind::Registration
                    | CompositionRoleKind::Orchestration
                    | CompositionRoleKind::Provision
            )
        });
        let composition_root = has_wiring_role
            && reached.len() >= policy.minimum_responsibilities
            && input.exported_symbols <= policy.maximum_exported_symbols
            && wiring_sites >= policy.minimum_wiring_sites
            && wired_all.len() >= policy.minimum_wired_responsibilities;

        results.push(CompositionEvidence {
            module: input.module.clone(),
            roles,
            composition_root,
            reached_responsibilities: reached.len(),
            wired_responsibilities: wired_all.len(),
            wiring_sites,
        });
    }
    results.sort_by(|a, b| js_locale_compare(&a.module, &b.module));
    results
}
