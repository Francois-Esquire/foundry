use std::collections::{BTreeMap, BTreeSet};

use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use spyglass_core::config::AnalysisPolicy;
use spyglass_core::internals::pipeline::PackageInternals;
use spyglass_core::lenses::responsibility_groups::{
    ResponsibilityEdgeInput, ResponsibilityRegionInput, group_responsibilities,
};
use spyglass_core::lenses::root_relative;

use crate::discovery::DiscoveredPackage;
use crate::surface_envelope::SurfaceReportV35;

use super::super::places::missing_internals_packages;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityGroupV2 {
    pub anchor: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_module: Option<String>,
    pub anchor_weight: f64,
    pub id: String,
    pub label: String,
    pub modules: Vec<String>,
    pub responsibilities: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityGroupsPackageV2 {
    pub groups: Vec<ResponsibilityGroupV2>,
    pub id: String,
    pub independent: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityGroupsEnvelope {
    pub missing: Vec<String>,
    pub packages: Vec<ResponsibilityGroupsPackageV2>,
}

#[must_use]
pub fn build_responsibility_groups_envelope(
    packages: &[DiscoveredPackage],
    surfaces: &BTreeMap<String, SurfaceReportV35>,
    internals: &BTreeMap<String, PackageInternals>,
    policy: &AnalysisPolicy,
) -> ResponsibilityGroupsEnvelope {
    let missing = missing_internals_packages(packages, surfaces, internals);

    let mut out_packages: Vec<ResponsibilityGroupsPackageV2> = packages
        .iter()
        .filter_map(|pkg| {
            let int = internals.get(&pkg.id)?;
            let root = &int.topology.package.root;
            let fan_in: FxHashMap<&str, usize> = int
                .topology
                .modules
                .iter()
                .map(|m| (m.id.as_str(), m.fan_in))
                .collect();
            let modules_by_region: FxHashMap<&str, &[String]> = int
                .responsibilities
                .regions
                .iter()
                .map(|r| (r.id.as_str(), r.modules.as_slice()))
                .collect();

            let regions: Vec<ResponsibilityRegionInput> = int
                .responsibilities
                .regions
                .iter()
                .map(|r| ResponsibilityRegionInput {
                    id: r.id.clone(),
                    label: r.label.clone(),
                })
                .collect();
            let edges: Vec<ResponsibilityEdgeInput> = int
                .responsibilities
                .relationships
                .iter()
                .map(|rel| ResponsibilityEdgeInput {
                    from: rel.from.clone(),
                    to: rel.to.clone(),
                    module_edges: rel.module_edges,
                    symbol_flow: rel.symbol_flow,
                })
                .collect();

            let grouped = group_responsibilities(
                &regions,
                &edges,
                policy.lenses.responsibility_modularity_epsilon,
            );
            let groups = grouped
                .groups
                .into_iter()
                .map(|g| {
                    let mut anchor_candidates: Vec<&str> = modules_by_region
                        .get(g.anchor.as_str())
                        .copied()
                        .unwrap_or(&[])
                        .iter()
                        .map(String::as_str)
                        .collect();
                    anchor_candidates.sort_by(|a, b| {
                        let fa = fan_in.get(a).copied().unwrap_or(0);
                        let fb = fan_in.get(b).copied().unwrap_or(0);
                        fb.cmp(&fa).then_with(|| a.cmp(b))
                    });
                    let anchor_module = anchor_candidates.first().map(|m| root_relative(root, m));

                    let members: BTreeSet<String> = g
                        .responsibilities
                        .iter()
                        .flat_map(|rid| {
                            modules_by_region
                                .get(rid.as_str())
                                .copied()
                                .unwrap_or(&[])
                                .iter()
                                .map(|m| root_relative(root, m))
                        })
                        .collect();

                    ResponsibilityGroupV2 {
                        anchor: g.anchor,
                        anchor_module,
                        anchor_weight: g.anchor_weight,
                        id: g.id,
                        label: g.label,
                        modules: members.into_iter().collect(),
                        responsibilities: g.responsibilities,
                    }
                })
                .collect();

            Some(ResponsibilityGroupsPackageV2 {
                groups,
                id: pkg.id.clone(),
                independent: grouped.independent,
            })
        })
        .collect();
    out_packages.sort_by(|a, b| a.id.cmp(&b.id));

    ResponsibilityGroupsEnvelope {
        missing,
        packages: out_packages,
    }
}
