use serde::{Deserialize, Serialize};

use crate::config::policy::AnalysisPolicy;
use crate::internals::locality::{SymbolLocalityReport, analyze_symbol_locality};
use crate::internals::primitives::{PrimitiveConventionReport, analyze_primitive_conventions};
use crate::internals::responsibilities::{
    InternalResponsibilityReport, analyze_internal_responsibilities,
};
use crate::internals::review::{PackageArchitectureReview, review_package_architecture};
use crate::internals::rewiring::{
    InternalRewiringPolicy, InternalRewiringReport, analyze_internal_rewiring_with_policy,
};
use crate::internals::topology::{
    InternalPackageTopology, PackageLocalReport, analyze_internal_package_topology,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum InternalAnalysisStage {
    Topology,
    Locality,
    Responsibilities,
    Primitives,
    Rewiring,
    Review,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageInternals {
    pub topology: InternalPackageTopology,
    pub locality: SymbolLocalityReport,
    pub responsibilities: InternalResponsibilityReport,
    pub primitives: PrimitiveConventionReport,
    pub rewiring: InternalRewiringReport,
    pub review: PackageArchitectureReview,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageInternalsPartial {
    pub topology: InternalPackageTopology,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locality: Option<SymbolLocalityReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub responsibilities: Option<InternalResponsibilityReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primitives: Option<PrimitiveConventionReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rewiring: Option<InternalRewiringReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<PackageArchitectureReview>,
}

fn run_rewiring(
    local: &PackageLocalReport,
    topology: &InternalPackageTopology,
    locality: &SymbolLocalityReport,
    responsibilities: &InternalResponsibilityReport,
    primitives: &PrimitiveConventionReport,
    policy: &AnalysisPolicy,
) -> InternalRewiringReport {
    let rewiring_policy = InternalRewiringPolicy::from_composition_root(&policy.composition_root);
    analyze_internal_rewiring_with_policy(
        local,
        topology,
        locality,
        responsibilities,
        primitives,
        &rewiring_policy,
    )
}

#[must_use]
pub fn package_internals(local: &PackageLocalReport, policy: &AnalysisPolicy) -> PackageInternals {
    let topology = analyze_internal_package_topology(local, &policy.internal_topology);
    let locality = analyze_symbol_locality(
        local,
        &topology,
        &policy.internal_locality,
        &policy.extraction.seed_kinds,
    );
    let responsibilities = analyze_internal_responsibilities(local, &topology, &locality);
    let primitives = analyze_primitive_conventions(
        local,
        &topology,
        &locality,
        &responsibilities,
        &policy.primitive_conventions,
    );
    let rewiring = run_rewiring(
        local,
        &topology,
        &locality,
        &responsibilities,
        &primitives,
        policy,
    );
    let review = review_package_architecture(&rewiring);

    PackageInternals {
        topology,
        locality,
        responsibilities,
        primitives,
        rewiring,
        review,
    }
}

#[must_use]
pub fn analyze_internals_through(
    local: &PackageLocalReport,
    policy: &AnalysisPolicy,
    through: InternalAnalysisStage,
) -> PackageInternalsPartial {
    let topology = analyze_internal_package_topology(local, &policy.internal_topology);
    let mut partial = PackageInternalsPartial {
        topology,
        locality: None,
        responsibilities: None,
        primitives: None,
        rewiring: None,
        review: None,
    };
    if through < InternalAnalysisStage::Locality {
        return partial;
    }
    let locality = analyze_symbol_locality(
        local,
        &partial.topology,
        &policy.internal_locality,
        &policy.extraction.seed_kinds,
    );
    if through < InternalAnalysisStage::Responsibilities {
        partial.locality = Some(locality);
        return partial;
    }
    let responsibilities = analyze_internal_responsibilities(local, &partial.topology, &locality);
    if through < InternalAnalysisStage::Primitives {
        partial.locality = Some(locality);
        partial.responsibilities = Some(responsibilities);
        return partial;
    }
    let primitives = analyze_primitive_conventions(
        local,
        &partial.topology,
        &locality,
        &responsibilities,
        &policy.primitive_conventions,
    );
    if through < InternalAnalysisStage::Rewiring {
        partial.locality = Some(locality);
        partial.responsibilities = Some(responsibilities);
        partial.primitives = Some(primitives);
        return partial;
    }
    let rewiring = run_rewiring(
        local,
        &partial.topology,
        &locality,
        &responsibilities,
        &primitives,
        policy,
    );
    let review =
        (through >= InternalAnalysisStage::Review).then(|| review_package_architecture(&rewiring));
    partial.locality = Some(locality);
    partial.responsibilities = Some(responsibilities);
    partial.primitives = Some(primitives);
    partial.rewiring = Some(rewiring);
    partial.review = review;
    partial
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::discovery::FileKind;
    use crate::internals::topology::{
        PackageLocalIdentity, PackageLocalImport, PackageLocalImportKind, PackageLocalImportScope,
        PackageLocalSourceFile, PackageLocalSymbol, SymbolKind,
    };

    #[test]
    fn runs_all_six_internals_stages_and_emits_canonical_json_keys() {
        let local = PackageLocalReport {
            package: PackageLocalIdentity {
                name: Some("@acme/app".to_owned()),
                path: "packages/app".to_owned(),
            },
            sources: vec![
                PackageLocalSourceFile {
                    path: "packages/app/src/auth/model.ts".to_owned(),
                    kind: FileKind::Source,
                },
                PackageLocalSourceFile {
                    path: "packages/app/src/auth/service.ts".to_owned(),
                    kind: FileKind::Source,
                },
            ],
            symbols: vec![PackageLocalSymbol {
                id: "packages/app/src/auth/model.ts#User".to_owned(),
                name: "User".to_owned(),
                kind: SymbolKind::Interface,
                declaration_file: "packages/app/src/auth/model.ts".to_owned(),
                exported: true,
                package_public: true,
                start_line: 1,
            }],
            imports: vec![PackageLocalImport {
                source_module: "packages/app/src/auth/service.ts".to_owned(),
                target_module: Some("packages/app/src/auth/model.ts".to_owned()),
                specifier: "./model".to_owned(),
                scope: PackageLocalImportScope::Internal,
                kind: PackageLocalImportKind::Type,
                imported_name: Some("User".to_owned()),
                local_name: Some("User".to_owned()),
                type_only: true,
                binding_occurrences: Some(1),
                members: None,
                uses: None,
            }],
            ..Default::default()
        };

        let policy = AnalysisPolicy::default();
        let full = package_internals(&local, &policy);
        let value = serde_json::to_value(&full).expect("serialize PackageInternals");
        for key in [
            "topology",
            "locality",
            "responsibilities",
            "primitives",
            "rewiring",
            "review",
        ] {
            assert!(value.get(key).is_some(), "missing key {key}");
        }

        let topology_only =
            analyze_internals_through(&local, &policy, InternalAnalysisStage::Topology);
        assert_eq!(topology_only.topology.summary.primary_modules, 2);
        assert!(topology_only.locality.is_none());
        assert!(topology_only.responsibilities.is_none());
        assert!(topology_only.primitives.is_none());
        assert!(topology_only.rewiring.is_none());
        assert!(topology_only.review.is_none());

        let partial =
            analyze_internals_through(&local, &policy, InternalAnalysisStage::Responsibilities);
        assert!(partial.locality.is_some());
        assert!(partial.responsibilities.is_some());
        assert!(partial.primitives.is_none());
        assert!(partial.rewiring.is_none());
        assert!(partial.review.is_none());
    }
}
