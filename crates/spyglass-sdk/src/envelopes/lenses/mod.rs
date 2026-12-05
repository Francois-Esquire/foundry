mod domains;
mod file_roles;
mod frequent_change;
mod import_traffic;
mod nesting;
mod package_sizes;
mod placement;
mod proximity;
mod responsibility_groups;
mod rules;

pub use domains::*;
pub use file_roles::*;
pub use frequent_change::*;
pub use import_traffic::*;
pub use nesting::*;
pub use package_sizes::*;
pub use placement::*;
pub use proximity::*;
pub use responsibility_groups::*;
pub use rules::*;

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use spyglass_core::config::domains::flatten_domains;
use spyglass_core::config::{AnalysisPolicy, WorkspaceConfig};
use spyglass_core::internals::pipeline::PackageInternals;
use spyglass_core::workspace::ingest::WorkspaceReport;
use spyglass_core::workspace::projections::WorkspaceProjections;

use crate::SdkError;
use crate::discovery::DiscoveredPackage;
use crate::surface_envelope::SurfaceReportV35;

use super::modules::{SemanticsModuleEdgeShardV5, SemanticsModuleIndexV5};
use super::places::{build_places_index, to_json};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LensEnvelopes {
    pub domains: DomainsEnvelope,
    pub file_roles: FileRolesEnvelope,
    pub frequent_change: FrequentChangeEnvelope,
    pub import_traffic: ImportTrafficEnvelope,
    pub nesting: NestingEnvelope,
    pub package_sizes: PackageSizesEnvelope,
    pub placement: PlacementEnvelope,
    pub proximity: ProximityEnvelope,
    pub responsibility_groups: ResponsibilityGroupsEnvelope,
    pub rules: RulesEnvelope,
}

#[derive(Clone, Copy)]
pub(crate) enum LensRef<'a> {
    Domains(&'a DomainsEnvelope),
    FileRoles(&'a FileRolesEnvelope),
    FrequentChange(&'a FrequentChangeEnvelope),
    ImportTraffic(&'a ImportTrafficEnvelope),
    Nesting(&'a NestingEnvelope),
    PackageSizes(&'a PackageSizesEnvelope),
    Placement(&'a PlacementEnvelope),
    Proximity(&'a ProximityEnvelope),
    ResponsibilityGroups(&'a ResponsibilityGroupsEnvelope),
    Rules(&'a RulesEnvelope),
}

impl LensRef<'_> {
    pub(crate) fn to_json(self) -> Result<String, SdkError> {
        match self {
            Self::Domains(v) => to_json(v),
            Self::FileRoles(v) => to_json(v),
            Self::FrequentChange(v) => to_json(v),
            Self::ImportTraffic(v) => to_json(v),
            Self::Nesting(v) => to_json(v),
            Self::PackageSizes(v) => to_json(v),
            Self::Placement(v) => to_json(v),
            Self::Proximity(v) => to_json(v),
            Self::ResponsibilityGroups(v) => to_json(v),
            Self::Rules(v) => to_json(v),
        }
    }

    pub(crate) fn to_value(self) -> Result<serde_json::Value, SdkError> {
        let result = match self {
            Self::Domains(v) => serde_json::to_value(v),
            Self::FileRoles(v) => serde_json::to_value(v),
            Self::FrequentChange(v) => serde_json::to_value(v),
            Self::ImportTraffic(v) => serde_json::to_value(v),
            Self::Nesting(v) => serde_json::to_value(v),
            Self::PackageSizes(v) => serde_json::to_value(v),
            Self::Placement(v) => serde_json::to_value(v),
            Self::Proximity(v) => serde_json::to_value(v),
            Self::ResponsibilityGroups(v) => serde_json::to_value(v),
            Self::Rules(v) => serde_json::to_value(v),
        };
        result.map_err(|err| SdkError::Serialization(err.to_string()))
    }
}

impl LensEnvelopes {
    pub(crate) fn entries(&self) -> [(&'static str, LensRef<'_>); 10] {
        [
            ("domains", LensRef::Domains(&self.domains)),
            ("file-roles", LensRef::FileRoles(&self.file_roles)),
            (
                "frequent-change",
                LensRef::FrequentChange(&self.frequent_change),
            ),
            (
                "import-traffic",
                LensRef::ImportTraffic(&self.import_traffic),
            ),
            ("nesting", LensRef::Nesting(&self.nesting)),
            ("package-sizes", LensRef::PackageSizes(&self.package_sizes)),
            ("placement", LensRef::Placement(&self.placement)),
            ("proximity", LensRef::Proximity(&self.proximity)),
            (
                "responsibility-groups",
                LensRef::ResponsibilityGroups(&self.responsibility_groups),
            ),
            ("rules", LensRef::Rules(&self.rules)),
        ]
    }

    pub(crate) fn get(&self, lens: &str) -> Result<LensRef<'_>, SdkError> {
        self.entries()
            .into_iter()
            .find_map(|(id, entry)| (id == lens).then_some(entry))
            .ok_or_else(|| SdkError::UnknownLens {
                lens: lens.to_owned(),
            })
    }

    pub fn lens_json_string(&self, lens: &str) -> Result<String, SdkError> {
        self.get(lens)?.to_json()
    }

    pub fn lens_json(&self, lens: &str) -> Result<serde_json::Value, SdkError> {
        self.get(lens)?.to_value()
    }
}

pub struct LensEnvelopesInput<'a> {
    pub packages: &'a [DiscoveredPackage],
    pub surfaces: &'a BTreeMap<String, SurfaceReportV35>,
    pub internals: &'a BTreeMap<String, PackageInternals>,
    pub workspace: &'a WorkspaceReport,
    pub projections: &'a WorkspaceProjections,
    pub module_index: &'a SemanticsModuleIndexV5,
    pub edge_shards: &'a [SemanticsModuleEdgeShardV5],
    pub config: &'a WorkspaceConfig,
    pub policy: &'a AnalysisPolicy,
}

#[must_use]
pub fn build_lens_envelopes(input: &LensEnvelopesInput<'_>) -> LensEnvelopes {
    let file_roles = build_file_roles_envelope(input.packages, input.surfaces, input.internals);
    let frequent_change =
        build_frequent_change_envelope(input.packages, input.surfaces, input.policy);
    let import_traffic = build_import_traffic_envelope(input.module_index, input.edge_shards);
    let nesting = build_nesting_envelope(
        input.packages,
        input.surfaces,
        input.internals,
        input.module_index,
    );
    let package_sizes = build_package_sizes_envelope(input.projections, input.module_index);
    let placement = build_placement_envelope(
        input.packages,
        input.surfaces,
        input.internals,
        input.module_index,
        input.policy,
    );
    let proximity = build_proximity_envelope(
        input.packages,
        input.surfaces,
        input.internals,
        input.workspace,
    );
    let responsibility_groups = build_responsibility_groups_envelope(
        input.packages,
        input.surfaces,
        input.internals,
        input.policy,
    );
    let flat_domains = flatten_domains(&input.config.domains);
    let shared_places = (!flat_domains.is_empty() || !input.config.rules.is_empty()).then(|| {
        let facets: Vec<&str> = flat_domains
            .iter()
            .flat_map(|d| d.declaration.facets.iter().map(String::as_str))
            .chain(input.config.rules.iter().map(|r| r.subject.as_str()))
            .collect();
        build_places_index(input.packages, input.surfaces, input.module_index, &facets)
    });
    let domains = match &shared_places {
        Some(places) if !flat_domains.is_empty() => {
            build_domains_envelope_with_places(&flat_domains, places, &placement)
        }
        _ => DomainsEnvelope::default(),
    };
    let rules = match &shared_places {
        Some(places) if !input.config.rules.is_empty() => build_rules_envelope_with_places(
            &input.config.rules,
            input.packages,
            input.surfaces,
            places,
        ),
        _ => RulesEnvelope::default(),
    };

    LensEnvelopes {
        domains,
        file_roles,
        frequent_change,
        import_traffic,
        nesting,
        package_sizes,
        placement,
        proximity,
        responsibility_groups,
        rules,
    }
}
