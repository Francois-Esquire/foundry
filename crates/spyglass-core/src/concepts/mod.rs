pub mod distribution;
pub mod inventory;
pub mod locality;
pub mod overlap;
pub mod ownership;
pub mod recentering;

use rustc_hash::FxHashMap;

use crate::evolution::coupling::FileChangeCouplingPair;

pub(super) fn index_pairs_by_file<'a>(
    pairs: &'a [FileChangeCouplingPair],
) -> FxHashMap<&'a str, Vec<&'a FileChangeCouplingPair>> {
    let mut by_file: FxHashMap<&'a str, Vec<&'a FileChangeCouplingPair>> = FxHashMap::default();
    for pair in pairs {
        by_file.entry(pair.left.as_str()).or_default().push(pair);
        by_file.entry(pair.right.as_str()).or_default().push(pair);
    }
    by_file
}

pub use distribution::{
    ConceptDistributionAnalysis, ConceptDistributionPolicy, ConceptDistributionReport,
    ConceptDistributionShape, ConceptDistributionSummary, analyze_concept_distribution,
    attach_concept_distribution,
};
pub use inventory::{
    ConceptEvidence, ConceptFamily, ConceptInventoryPolicy, ConceptInventoryReport,
    ConceptInventorySummary, ConceptRelationshipKind, ConceptRepresentation,
    ConceptRepresentationRelationship, ConceptSeed, ConceptSeedKind, build_concept_inventory,
};
pub use locality::{
    BehavioralLocalityModifier, BehavioralLocalityPolicy, BehavioralLocalityShape,
    ConceptBehavioralLocality, ConceptBehavioralLocalityInput, ConceptBehavioralLocalityReport,
    ConceptBehavioralLocalitySummary, analyze_concept_behavioral_locality, assess_locality,
};
pub use overlap::{
    ConceptAssignability, ConceptOverlapCandidate, ConceptOverlapDimension, ConceptOverlapPolicy,
    ConceptOverlapReport, ConceptOverlapShape, ConceptOverlapSummary, analyze_concept_overlap,
    assess_overlap, generate_overlap_pairs,
};
pub use ownership::{
    ConceptOwnershipAnalysis, ConceptOwnershipCenter, ConceptOwnershipInput,
    ConceptOwnershipPolicy, ConceptOwnershipReport, ConceptOwnershipSummary,
    ConceptOwnershipTension, ConceptOwnershipTensionKind, OwnershipAlignment, OwnershipRole,
    analyze_concept_ownership, assess_ownership,
};
pub use recentering::{
    ConceptRecenteringPolicy, ConceptRecenteringReport, RecenteringCandidate,
    RecenteringCandidateInput, RecenteringCandidateReport, analyze_concept_recentering_candidates,
};
