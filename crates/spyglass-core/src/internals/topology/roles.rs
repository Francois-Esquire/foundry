use std::collections::BTreeMap;

use rustc_hash::FxHashMap;

use crate::config::policy::InternalTopologyPolicy;
use crate::discovery::{FileKind, ModuleRoleKind};
use crate::surface::gravity::TarjanArticulation;

use super::types::{
    ALL_FILE_KINDS, HighFanCutoff, InternalCycle, InternalCycleScope, InternalDirectoryNode,
    InternalLayer, InternalModuleEdge, InternalModuleNode, InternalModuleRole,
    InternalModuleRoleAssignment, InternalRegionNode, InternalSeam, InternalTopologyDistributions,
    InternalTopologySummary, high_fan_cutoff, internal_distribution,
};

pub(super) struct RoleAssignmentResult {
    pub(super) roles: Vec<InternalModuleRoleAssignment>,
    pub(super) fan_ins: Vec<usize>,
    pub(super) fan_outs: Vec<usize>,
    pub(super) fi_cutoff: Option<usize>,
    pub(super) fo_cutoff: Option<usize>,
}

pub(super) fn assign_module_roles(
    primary_modules: &[String],
    module_by_id: &FxHashMap<&str, &InternalModuleNode>,
    art: &TarjanArticulation,
    policy: &InternalTopologyPolicy,
) -> RoleAssignmentResult {
    let fan_ins: Vec<usize> = primary_modules
        .iter()
        .map(|id| module_by_id.get(id.as_str()).map_or(0, |m| m.fan_in))
        .collect();
    let fan_outs: Vec<usize> = primary_modules
        .iter()
        .map(|id| module_by_id.get(id.as_str()).map_or(0, |m| m.fan_out))
        .collect();
    let fi_cutoff = high_fan_cutoff(
        &fan_ins,
        policy.high_fan_minimum,
        policy.high_fan_percentile,
    );
    let fo_cutoff = high_fan_cutoff(
        &fan_outs,
        policy.high_fan_minimum,
        policy.high_fan_percentile,
    );

    let mut roles: Vec<InternalModuleRoleAssignment> = Vec::new();
    for id in primary_modules {
        let Some(module) = module_by_id.get(id.as_str()) else {
            continue;
        };
        let mut assigned = Vec::new();
        if module.fan_in == 0 && module.fan_out == 0 {
            assigned.push(InternalModuleRole::Isolated);
        } else if module.fan_in == 0 {
            assigned.push(InternalModuleRole::DependencySource);
        } else if module.fan_out == 0 {
            assigned.push(InternalModuleRole::DependencySink);
        }
        if fi_cutoff.is_some_and(|cutoff| module.fan_in >= cutoff) {
            assigned.push(InternalModuleRole::HighFanIn);
        }
        if fo_cutoff.is_some_and(|cutoff| module.fan_out >= cutoff) {
            assigned.push(InternalModuleRole::HighFanOut);
        }
        if module.syntactic_role.kind == ModuleRoleKind::Aggregator {
            assigned.push(InternalModuleRole::Aggregator);
        }
        if art.bridges.contains(id) {
            assigned.push(InternalModuleRole::Bridge);
        }
        if art.undirected_degree.get(id).copied().unwrap_or(0) == 1
            && module.syntactic_role.kind != ModuleRoleKind::Aggregator
        {
            assigned.push(InternalModuleRole::Satellite);
        }
        if module.cycle.is_some() {
            assigned.push(InternalModuleRole::CycleMember);
        }
        if !assigned.is_empty() {
            roles.push(InternalModuleRoleAssignment {
                module: id.clone(),
                roles: assigned,
            });
        }
    }

    RoleAssignmentResult {
        roles,
        fan_ins,
        fan_outs,
        fi_cutoff,
        fo_cutoff,
    }
}

pub(super) struct TopologySummaryInputs<'a> {
    pub(super) kind_of: &'a FxHashMap<String, FileKind>,
    pub(super) primary_modules: &'a [String],
    pub(super) modules: &'a [InternalModuleNode],
    pub(super) edges: &'a [InternalModuleEdge],
    pub(super) directories: &'a [InternalDirectoryNode],
    pub(super) regions: &'a [InternalRegionNode],
    pub(super) seams: &'a [InternalSeam],
    pub(super) cycles: &'a [InternalCycle],
    pub(super) layers: &'a [InternalLayer],
    pub(super) role_result: &'a RoleAssignmentResult,
    pub(super) self_imports: &'a [String],
    pub(super) weak_components: usize,
}

pub(super) fn build_topology_summary(
    inputs: &TopologySummaryInputs<'_>,
) -> InternalTopologySummary {
    let roles = &inputs.role_result.roles;
    let role_count = |role: InternalModuleRole| {
        roles
            .iter()
            .filter(|assignment| assignment.roles.contains(&role))
            .count()
    };

    let mut modules_by_kind: BTreeMap<FileKind, usize> =
        ALL_FILE_KINDS.into_iter().map(|k| (k, 0)).collect();
    for module in inputs.modules {
        *modules_by_kind.entry(module.file_kind).or_insert(0) += 1;
    }

    let mut context_edges_by_kind: BTreeMap<FileKind, usize> =
        ALL_FILE_KINDS.into_iter().map(|k| (k, 0)).collect();
    for edge in inputs.edges {
        if !edge.primary {
            let kind = inputs
                .kind_of
                .get(&edge.source)
                .copied()
                .unwrap_or(FileKind::Other);
            *context_edges_by_kind.entry(kind).or_insert(0) += 1;
        }
    }

    let primary_edge_symbol_counts: Vec<usize> = inputs
        .edges
        .iter()
        .filter(|e| e.primary)
        .map(|e| e.symbols.len())
        .collect();
    let dir_module_counts: Vec<usize> = inputs
        .directories
        .iter()
        .map(|d| d.direct_modules.len())
        .collect();
    let seam_edge_counts: Vec<usize> = inputs.seams.iter().map(|s| s.module_edges).collect();

    InternalTopologySummary {
        aggregators: role_count(InternalModuleRole::Aggregator),
        bridges: role_count(InternalModuleRole::Bridge),
        context_edges_by_kind,
        cross_region_cycles: inputs
            .cycles
            .iter()
            .filter(|c| c.scope == InternalCycleScope::CrossRegion)
            .count(),
        cycle_members: inputs.cycles.iter().map(|c| c.modules.len()).sum(),
        cycles: inputs.cycles.len(),
        dependency_sinks: role_count(InternalModuleRole::DependencySink),
        dependency_sources: role_count(InternalModuleRole::DependencySource),
        directories: inputs.directories.len(),
        distributions: InternalTopologyDistributions {
            fan_in: internal_distribution(&inputs.role_result.fan_ins),
            fan_out: internal_distribution(&inputs.role_result.fan_outs),
            edge_symbols: internal_distribution(&primary_edge_symbol_counts),
            directory_modules: internal_distribution(&dir_module_counts),
            seam_module_edges: internal_distribution(&seam_edge_counts),
        },
        edges: inputs.edges.len(),
        high_fan_cutoff: HighFanCutoff {
            fan_in: inputs.role_result.fi_cutoff.unwrap_or(0),
            fan_out: inputs.role_result.fo_cutoff.unwrap_or(0),
        },
        high_fan_in: role_count(InternalModuleRole::HighFanIn),
        high_fan_out: role_count(InternalModuleRole::HighFanOut),
        isolated: role_count(InternalModuleRole::Isolated),
        largest_cycle: inputs.cycles.first().map_or(0, |c| c.modules.len()),
        layers: inputs.layers.len(),
        modules: inputs.modules.len(),
        modules_by_kind,
        primary_edges: primary_edge_symbol_counts.len(),
        primary_modules: inputs.primary_modules.len(),
        regions: inputs.regions.len(),
        satellites: role_count(InternalModuleRole::Satellite),
        seams: inputs.seams.len(),
        self_imports: inputs.self_imports.len(),
        weak_components: inputs.weak_components,
    }
}
