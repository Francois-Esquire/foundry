mod composition;
mod policy;
mod summary;
mod types;

use std::collections::VecDeque;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::internals::composition::ImportUses;
use crate::internals::locality::{SymbolLocalityFinding, SymbolLocalityReport};
use crate::internals::primitives::{
    ArchitecturalRole, ArchitecturalRoleFinding, ArchitecturalScopeClass, ConventionDimension,
    ConventionDimensionSummary, ConventionScope, PlacementConvention, PrimitiveConventionReport,
    PrimitiveModuleFinding,
};
use crate::internals::responsibilities::{
    InternalResponsibilityReport, ResponsibilityAmbiguityReason, ResponsibilityModuleEvidence,
    ResponsibilityRegion,
};
use crate::internals::topology::{
    InternalCycle, InternalModuleEdge, InternalModuleNode, InternalPackageTopology,
    InternalSymbolConsumer, PackageLocalDeclaration, PackageLocalReport, package_prefix,
    strip_package_prefix,
};

use composition::compute_composition_evidence;

pub use composition::{ALL_COMPOSITION_ROLES, WIRING_ROLES, composition_role_definition};
pub use policy::*;
pub use summary::{
    format_role_counts, role_counts, role_groups, scenario_id, scope_group_key, scope_groups,
    subject_ids, summarize_rewiring,
};
pub use types::*;

pub struct RewiringFacts<'a> {
    pub responsibilities: &'a InternalResponsibilityReport,
    pub primitives: &'a PrimitiveConventionReport,
    pub policy: InternalRewiringPolicy,
    pub module_node: FxHashMap<&'a str, &'a InternalModuleNode>,
    pub primary_modules: Vec<&'a InternalModuleNode>,
    pub edges_by_source: FxHashMap<&'a str, Vec<&'a InternalModuleEdge>>,
    pub edges_by_target: FxHashMap<&'a str, Vec<&'a InternalModuleEdge>>,
    pub edge_by_key: FxHashMap<(&'a str, &'a str), &'a InternalModuleEdge>,
    pub module_evidence: FxHashMap<&'a str, &'a ResponsibilityModuleEvidence>,
    pub region_by_id: FxHashMap<&'a str, &'a ResponsibilityRegion>,
    pub ambiguity_of: FxHashMap<&'a str, ResponsibilityAmbiguityReason>,
    pub finding_by_id: FxHashMap<&'a str, &'a ArchitecturalRoleFinding>,
    pub findings_by_module: FxHashMap<&'a str, Vec<&'a ArchitecturalRoleFinding>>,
    pub module_finding: FxHashMap<&'a str, &'a PrimitiveModuleFinding>,
    pub locality_by_id: FxHashMap<&'a str, &'a SymbolLocalityFinding>,
    pub declaration_by_id: FxHashMap<&'a str, &'a PackageLocalDeclaration>,
    pub package_public: FxHashSet<&'a str>,
    pub consumers_of: FxHashMap<&'a str, &'a [InternalSymbolConsumer]>,
    pub cycle_by_id: FxHashMap<&'a str, &'a InternalCycle>,
    pub convention_by_id: FxHashMap<&'a str, &'a PlacementConvention>,
    pub composition_by_module: FxHashMap<String, RewiringCompositionEvidence>,
}

impl<'a> RewiringFacts<'a> {
    #[must_use]
    pub fn build(
        local: &'a PackageLocalReport,
        topology: &'a InternalPackageTopology,
        locality: &'a SymbolLocalityReport,
        responsibilities: &'a InternalResponsibilityReport,
        primitives: &'a PrimitiveConventionReport,
        policy: InternalRewiringPolicy,
    ) -> Self {
        let prefix = package_prefix(&responsibilities.package.root);

        let module_node: FxHashMap<&'a str, &'a InternalModuleNode> = topology
            .modules
            .iter()
            .map(|m| (m.id.as_str(), m))
            .collect();
        let primary_modules: Vec<&'a InternalModuleNode> =
            topology.modules.iter().filter(|m| m.primary).collect();
        let primary_edges: Vec<&'a InternalModuleEdge> =
            topology.edges.iter().filter(|e| e.primary).collect();

        let mut edges_by_source: FxHashMap<&'a str, Vec<&'a InternalModuleEdge>> =
            FxHashMap::default();
        let mut edges_by_target: FxHashMap<&'a str, Vec<&'a InternalModuleEdge>> =
            FxHashMap::default();
        let mut edge_by_key: FxHashMap<(&'a str, &'a str), &'a InternalModuleEdge> =
            FxHashMap::default();
        for &edge in &primary_edges {
            edges_by_source
                .entry(edge.source.as_str())
                .or_default()
                .push(edge);
            edges_by_target
                .entry(edge.target.as_str())
                .or_default()
                .push(edge);
            edge_by_key.insert((edge.source.as_str(), edge.target.as_str()), edge);
        }

        let module_evidence: FxHashMap<&'a str, &'a ResponsibilityModuleEvidence> =
            responsibilities
                .modules
                .iter()
                .map(|m| (m.module.as_str(), m))
                .collect();
        let region_by_id: FxHashMap<&'a str, &'a ResponsibilityRegion> = responsibilities
            .regions
            .iter()
            .map(|r| (r.id.as_str(), r))
            .collect();
        let ambiguity_of: FxHashMap<&'a str, ResponsibilityAmbiguityReason> = responsibilities
            .unresolved
            .iter()
            .map(|u| (u.module.as_str(), u.reason))
            .collect();

        let finding_by_id: FxHashMap<&'a str, &'a ArchitecturalRoleFinding> = primitives
            .symbols
            .iter()
            .map(|s| (s.symbol_id.as_str(), s))
            .collect();
        let mut findings_by_module: FxHashMap<&'a str, Vec<&'a ArchitecturalRoleFinding>> =
            FxHashMap::default();
        for finding in &primitives.symbols {
            findings_by_module
                .entry(finding.declaration.module.as_str())
                .or_default()
                .push(finding);
        }
        let module_finding: FxHashMap<&'a str, &'a PrimitiveModuleFinding> = primitives
            .modules
            .iter()
            .map(|m| (m.module.as_str(), m))
            .collect();
        let locality_by_id: FxHashMap<&'a str, &'a SymbolLocalityFinding> = locality
            .symbols
            .iter()
            .map(|s| (s.symbol_id.as_str(), s))
            .collect();
        let declaration_by_id: FxHashMap<&'a str, &'a PackageLocalDeclaration> = local
            .declarations
            .iter()
            .map(|d| (d.symbol_id.as_str(), d))
            .collect();
        let package_public: FxHashSet<&'a str> = local
            .symbols
            .iter()
            .filter(|s| s.package_public)
            .map(|s| s.id.as_str())
            .collect();
        let consumers_of: FxHashMap<&'a str, &'a [InternalSymbolConsumer]> = topology
            .consumed_surface
            .iter()
            .map(|entry| (entry.symbol_id.as_str(), entry.consumers.as_slice()))
            .collect();
        let cycle_by_id: FxHashMap<&'a str, &'a InternalCycle> =
            topology.cycles.iter().map(|c| (c.id.as_str(), c)).collect();
        let convention_by_id: FxHashMap<&'a str, &'a PlacementConvention> = primitives
            .conventions
            .iter()
            .map(|c| (c.id.as_str(), c))
            .collect();

        let mut uses_by_source_target: FxHashMap<(&'a str, &'a str), ImportUses> =
            FxHashMap::default();
        for site in &local.imports {
            let (Some(uses), Some(target_module)) = (site.uses, site.target_module.as_deref())
            else {
                continue;
            };
            let source_rel = strip_package_prefix(&site.source_module, &prefix);
            let target_rel = strip_package_prefix(target_module, &prefix);
            let entry = uses_by_source_target
                .entry((source_rel, target_rel))
                .or_default();
            entry.constructed += uses.constructed;
            entry.called += uses.called;
            entry.argument += uses.argument;
            entry.collected += uses.collected;
            entry.rendered += uses.rendered;
        }

        let mut facts = Self {
            responsibilities,
            primitives,
            policy,
            module_node,
            primary_modules,
            edges_by_source,
            edges_by_target,
            edge_by_key,
            module_evidence,
            region_by_id,
            ambiguity_of,
            finding_by_id,
            findings_by_module,
            module_finding,
            locality_by_id,
            declaration_by_id,
            package_public,
            consumers_of,
            cycle_by_id,
            convention_by_id,
            composition_by_module: FxHashMap::default(),
        };

        let mut composition_by_module = FxHashMap::default();
        for &node in &facts.primary_modules {
            let entry = compute_composition_evidence(node, &facts, local, &uses_by_source_target);
            composition_by_module.insert(node.id.clone(), entry);
        }
        facts.composition_by_module = composition_by_module;
        facts
    }

    #[must_use]
    pub fn region_of(&self, module: &str) -> Option<&'a str> {
        self.module_evidence
            .get(module)
            .and_then(|e| e.region.as_deref())
    }

    #[must_use]
    pub fn convention_group(
        &self,
        role: ArchitecturalRole,
        scope: ArchitecturalScopeClass,
        dimension: ConventionDimension,
    ) -> Option<&'a ConventionDimensionSummary> {
        let target_scope = ConventionScope::from(scope);
        self.primitives
            .convention_groups
            .iter()
            .find(|g| g.role == role && g.scope == target_scope)
            .and_then(|g| g.dimensions.get(&dimension))
    }

    #[must_use]
    pub fn classify_edge(&self, source: &str, target: &str) -> EdgeBoundaryClass {
        match (self.region_of(source), self.region_of(target)) {
            (Some(a), Some(b)) if a == b => EdgeBoundaryClass::Within,
            (Some(_), Some(_)) => EdgeBoundaryClass::Cross,
            _ => EdgeBoundaryClass::Unresolved,
        }
    }

    #[must_use]
    pub fn reaches(&self, from: &str, goal: impl Fn(&str) -> bool) -> bool {
        let mut seen: FxHashSet<&str> = FxHashSet::default();
        seen.insert(from);
        let mut queue = VecDeque::new();
        queue.push_back(from);
        while let Some(current) = queue.pop_front() {
            if let Some(edges) = self.edges_by_source.get(current) {
                for edge in edges {
                    let target = edge.target.as_str();
                    if seen.contains(target) {
                        continue;
                    }
                    if goal(target) {
                        return true;
                    }
                    seen.insert(target);
                    queue.push_back(target);
                }
            }
        }
        false
    }

    #[must_use]
    pub fn still_cyclic(&self, module: &str, removed: &FxHashSet<(&str, &str)>) -> bool {
        let Some(cycle_id) = self
            .module_node
            .get(module)
            .and_then(|n| n.cycle.as_deref())
        else {
            return false;
        };
        let Some(cycle) = self.cycle_by_id.get(cycle_id) else {
            return false;
        };
        let members: FxHashSet<&str> = cycle.modules.iter().map(String::as_str).collect();
        let next_of = |m: &str| -> Vec<&'a str> {
            self.edges_by_source
                .get(m)
                .map(|edges| {
                    edges
                        .iter()
                        .filter(|e| {
                            members.contains(e.target.as_str())
                                && !removed.contains(&(e.source.as_str(), e.target.as_str()))
                        })
                        .map(|e| e.target.as_str())
                        .collect()
                })
                .unwrap_or_default()
        };
        let mut seen: FxHashSet<&str> = FxHashSet::default();
        let mut queue: VecDeque<&str> = next_of(module).into_iter().collect();
        while let Some(current) = queue.pop_front() {
            if current == module {
                return true;
            }
            if !seen.insert(current) {
                continue;
            }
            for target in next_of(current) {
                queue.push_back(target);
            }
        }
        false
    }

    #[must_use]
    pub fn is_root(&self, module: &str) -> bool {
        self.composition_by_module
            .get(module)
            .is_some_and(|c| c.composition_root)
    }

    #[must_use]
    pub fn edge_between(&self, source: &str, target: &str) -> Option<&'a InternalModuleEdge> {
        self.edge_by_key.get(&(source, target)).copied()
    }
}
