use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use spyglass_core::internals::pipeline::PackageInternals;
use spyglass_core::internals::topology::InternalModuleRole;
use spyglass_core::lenses::file_roles::{FileRole, classify_file_role};
use spyglass_core::lenses::root_relative;

use crate::discovery::DiscoveredPackage;
use crate::surface_envelope::SurfaceReportV35;

use super::super::places::missing_internals_packages;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRoleModuleV1 {
    pub fan_in: usize,
    pub high_fan_in: bool,
    pub module: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<FileRole>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRolesPackageV1 {
    pub high_fan_in_cutoff: usize,
    pub id: String,
    pub modules: Vec<FileRoleModuleV1>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRolesEnvelope {
    pub missing: Vec<String>,
    pub packages: Vec<FileRolesPackageV1>,
}

#[must_use]
pub fn build_file_roles_envelope(
    packages: &[DiscoveredPackage],
    surfaces: &BTreeMap<String, SurfaceReportV35>,
    internals: &BTreeMap<String, PackageInternals>,
) -> FileRolesEnvelope {
    let missing = missing_internals_packages(packages, surfaces, internals);
    let mut out_packages: Vec<FileRolesPackageV1> = packages
        .iter()
        .filter_map(|pkg| {
            let int = internals.get(&pkg.id)?;
            let root = &int.topology.package.root;
            let evidence_by_mod: FxHashMap<&str, &_> = int
                .primitives
                .modules
                .iter()
                .map(|m| (m.module.as_str(), m))
                .collect();
            let comp_roots: FxHashSet<&str> = int
                .rewiring
                .composition
                .iter()
                .filter(|c| c.composition_root)
                .map(|c| c.module.as_str())
                .collect();
            let high_fan_in: FxHashSet<&str> = int
                .topology
                .roles
                .iter()
                .filter(|a| a.roles.contains(&InternalModuleRole::HighFanIn))
                .map(|a| a.module.as_str())
                .collect();

            let mut modules: Vec<FileRoleModuleV1> = int
                .topology
                .modules
                .iter()
                .map(|m| {
                    let is_root = comp_roots.contains(m.id.as_str());
                    let role = if is_root {
                        Some(FileRole::Junction)
                    } else {
                        evidence_by_mod
                            .get(m.id.as_str())
                            .and_then(|ev| classify_file_role(&ev.to_file_role_evidence(false)))
                    };
                    FileRoleModuleV1 {
                        fan_in: m.fan_in,
                        high_fan_in: high_fan_in.contains(m.id.as_str()),
                        module: root_relative(root, &m.id),
                        role,
                    }
                })
                .collect();
            modules.sort_by(|a, b| a.module.cmp(&b.module));

            Some(FileRolesPackageV1 {
                high_fan_in_cutoff: int.topology.summary.high_fan_cutoff.fan_in,
                id: pkg.id.clone(),
                modules,
            })
        })
        .collect();
    out_packages.sort_by(|a, b| a.id.cmp(&b.id));

    FileRolesEnvelope {
        missing,
        packages: out_packages,
    }
}
