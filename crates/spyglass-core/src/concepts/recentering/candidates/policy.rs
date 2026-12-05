use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringCandidatesGatePolicy {
    pub min_evidence_dimensions: usize,
    pub min_strong_behaviors: usize,
}

impl Default for RecenteringCandidatesGatePolicy {
    fn default() -> Self {
        Self {
            min_evidence_dimensions: 2,
            min_strong_behaviors: 3,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringScatterPolicy {
    pub min_strong_modules: usize,
    pub min_strong_packages: usize,
    pub max_top_two_module_share: f64,
    pub max_weak_share: f64,
}

impl Default for RecenteringScatterPolicy {
    fn default() -> Self {
        Self {
            min_strong_modules: 3,
            min_strong_packages: 2,
            max_top_two_module_share: 0.8,
            max_weak_share: 0.5,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringImplementationScatterPolicy {
    pub min_supporting_behaviors: usize,
}

impl Default for RecenteringImplementationScatterPolicy {
    fn default() -> Self {
        Self {
            min_supporting_behaviors: 2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringBoundaryFrictionPolicy {
    pub min_import_sites: usize,
    pub min_source_modules: usize,
    pub min_foreign_return_behaviors: usize,
}

impl Default for RecenteringBoundaryFrictionPolicy {
    fn default() -> Self {
        Self {
            min_import_sites: 20,
            min_source_modules: 3,
            min_foreign_return_behaviors: 2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringDependencyMisalignmentPolicy {
    pub min_strong_share: f64,
    pub min_seed_import_site_share: f64,
}

impl Default for RecenteringDependencyMisalignmentPolicy {
    fn default() -> Self {
        Self {
            min_strong_share: 0.75,
            min_seed_import_site_share: 0.5,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringTemporalPolicy {
    pub min_cross_package_couplings: usize,
}

impl Default for RecenteringTemporalPolicy {
    fn default() -> Self {
        Self {
            min_cross_package_couplings: 1,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub struct MiscenteringGravityWeights {
    pub behavioral_locality: f64,
    pub symbol_distribution: f64,
    pub consumer_gravity: f64,
}

impl Default for MiscenteringGravityWeights {
    fn default() -> Self {
        Self {
            behavioral_locality: 0.6,
            symbol_distribution: 0.25,
            consumer_gravity: 0.15,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MiscenteringExternalPolicy {
    pub min_alternative_gravity: f64,
    pub min_mismatch: f64,
}

impl Default for MiscenteringExternalPolicy {
    fn default() -> Self {
        Self {
            min_alternative_gravity: 0.5,
            min_mismatch: 0.25,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MiscenteringSplitPolicy {
    pub max_top_gravity: f64,
    pub min_share: f64,
    pub min_packages: usize,
}

impl Default for MiscenteringSplitPolicy {
    fn default() -> Self {
        Self {
            max_top_gravity: 0.5,
            min_share: 0.2,
            min_packages: 2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MiscenteringDriftPolicy {
    pub min_foreign_share: f64,
    pub min_foreign_behaviors: usize,
}

impl Default for MiscenteringDriftPolicy {
    fn default() -> Self {
        Self {
            min_foreign_share: 0.5,
            min_foreign_behaviors: 3,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MiscenteringPolicy {
    pub weights: MiscenteringGravityWeights,
    pub min_evidence_families: usize,
    pub min_family_share: f64,
    pub external: MiscenteringExternalPolicy,
    pub split: MiscenteringSplitPolicy,
    pub drift: MiscenteringDriftPolicy,
    pub report_top_findings: usize,
}

impl Default for MiscenteringPolicy {
    fn default() -> Self {
        Self {
            weights: MiscenteringGravityWeights::default(),
            min_evidence_families: 2,
            min_family_share: 0.5,
            external: MiscenteringExternalPolicy::default(),
            split: MiscenteringSplitPolicy::default(),
            drift: MiscenteringDriftPolicy::default(),
            report_top_findings: 5,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringScenariosPolicy {
    pub min_observed_center_share: f64,
    pub min_supporting_families: usize,
    pub max_scenarios_per_finding: usize,
    pub allow_weak_rehome: bool,
    pub report_top_findings: usize,
    pub report_top_scenarios_per_finding: usize,
}

impl Default for RecenteringScenariosPolicy {
    fn default() -> Self {
        Self {
            min_observed_center_share: 0.2,
            min_supporting_families: 2,
            max_scenarios_per_finding: 6,
            allow_weak_rehome: false,
            report_top_findings: 5,
            report_top_scenarios_per_finding: 4,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringImpactPolicy {
    pub require_exclusive_concept_contribution_for_elimination: bool,
    pub single_package_distributed_min_modules: usize,
    pub report_top_findings: usize,
    pub report_top_scenarios_per_finding: usize,
}

impl Default for RecenteringImpactPolicy {
    fn default() -> Self {
        Self {
            require_exclusive_concept_contribution_for_elimination: true,
            single_package_distributed_min_modules: 3,
            report_top_findings: 5,
            report_top_scenarios_per_finding: 4,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringReviewPolicy {
    pub require_certain_evidence: bool,
    pub report_top_findings: usize,
    pub report_top_scenarios_per_finding: usize,
}

impl Default for RecenteringReviewPolicy {
    fn default() -> Self {
        Self {
            require_certain_evidence: true,
            report_top_findings: 5,
            report_top_scenarios_per_finding: 4,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptRecenteringPolicy {
    pub candidates: RecenteringCandidatesGatePolicy,
    pub scatter: RecenteringScatterPolicy,
    pub implementation_scatter: RecenteringImplementationScatterPolicy,
    pub boundary_friction: RecenteringBoundaryFrictionPolicy,
    pub dependency_misalignment: RecenteringDependencyMisalignmentPolicy,
    pub temporal: RecenteringTemporalPolicy,
    pub report_top_candidates: usize,
    pub miscentering: MiscenteringPolicy,
    pub scenarios: RecenteringScenariosPolicy,
    pub impact: RecenteringImpactPolicy,
    pub review: RecenteringReviewPolicy,
}

impl Default for ConceptRecenteringPolicy {
    fn default() -> Self {
        Self {
            candidates: RecenteringCandidatesGatePolicy::default(),
            scatter: RecenteringScatterPolicy::default(),
            implementation_scatter: RecenteringImplementationScatterPolicy::default(),
            boundary_friction: RecenteringBoundaryFrictionPolicy::default(),
            dependency_misalignment: RecenteringDependencyMisalignmentPolicy::default(),
            temporal: RecenteringTemporalPolicy::default(),
            report_top_candidates: 10,
            miscentering: MiscenteringPolicy::default(),
            scenarios: RecenteringScenariosPolicy::default(),
            impact: RecenteringImpactPolicy::default(),
            review: RecenteringReviewPolicy::default(),
        }
    }
}
